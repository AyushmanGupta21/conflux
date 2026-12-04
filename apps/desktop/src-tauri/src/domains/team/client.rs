//! Typed client for the shared coordination API (slice 1: `apps/api/src/agents/agentRoutes.ts`,
//! all under `/api/v1/projects/:projectId`).
//!
//! Requests go through the signed-in session ([`Api`], i.e. `AuthService::api_request` over
//! `services::http`): the access token is attached there and never touches this module, a URL,
//! a log line, an event or an IPC payload.
//!
//! Everything the server returns is untrusted: it is parsed into typed structs, ids that are
//! later put into a route are checked against the server's id format, lists are capped and
//! every text field is stripped of control characters and length-limited. Everything this
//! client sends that people wrote or a model produced (titles, notes, summaries) is
//! secret-redacted first.

use std::sync::Arc;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::domains::auth::{Api, ApiResponse};
use crate::services::redact;

/// Server limits (`agentRoutes.ts`).
pub const MAX_NAME: usize = 80;
pub const MAX_ROLE: usize = 40;
pub const MAX_TITLE: usize = 300;
pub const MAX_DESCRIPTION: usize = 20_000;
pub const MAX_NOTE: usize = 4_000;
pub const MAX_PATH: usize = 500;
/// Most rows kept from one list response.
pub const MAX_ROWS: usize = 200;
const MAX_SHORT: usize = 128;

// ------------------------------------------------------------------ validation helpers

/// `^<prefix>[0-9A-Z]{26}$` (server ULID ids).
pub fn valid_id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|rest| rest.len() == 26 && rest.bytes().all(|b| b.is_ascii_digit() || b.is_ascii_uppercase()))
}

/// The server's capability vocabulary (`apps/api/src/agents/capabilities.ts`): what a task can
/// require. The same strings this device's tools require and its agents are granted.
pub const TASK_CAPABILITIES: [&str; 6] = ["fs:read", "fs:write", "exec:run", "git:read", "git:write", "mcp:invoke"];
/// At most this many requirements per task, and capabilities per agent (`capabilities.ts`).
pub const MAX_TASK_REQUIREMENTS: usize = 8;
pub const MAX_AGENT_CAPABILITIES: usize = 16;

/// `scope:name`, lowercase (`^[a-z][a-z0-9_-]*:[a-z][a-z0-9_-]*$`), at most 40 characters.
fn well_formed_capability(c: &str) -> bool {
    let part = |p: &str| p.as_bytes().first().is_some_and(u8::is_ascii_lowercase) && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-');
    c.len() <= 40 && c.split_once(':').is_some_and(|(scope, name)| part(scope) && part(name))
}

/// An agent's capabilities as the server accepts them: well-formed, sorted, unique, capped.
pub fn declared_capabilities(capabilities: &[String]) -> Vec<String> {
    let mut list: Vec<String> = capabilities.iter().map(|c| c.trim().to_string()).filter(|c| well_formed_capability(c)).collect();
    list.sort();
    list.dedup();
    list.truncate(MAX_AGENT_CAPABILITIES);
    list
}

/// The server's opaque client id format (`^[A-Za-z0-9_.:-]{1,128}$`).
pub fn valid_opaque(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

/// Untrusted text: control characters become spaces (newlines survive when `multiline`),
/// at most `max` characters, trimmed.
pub fn clean_text(s: &str, max: usize, multiline: bool) -> String {
    let mut out = String::with_capacity(s.len().min(max * 4));
    for (n, c) in s.chars().enumerate() {
        if n >= max {
            break;
        }
        out.push(if multiline && c == '\n' { '\n' } else if c.is_control() { ' ' } else { c });
    }
    out.trim().to_string()
}

fn clean_opt(s: &Option<String>, max: usize, multiline: bool) -> Option<String> {
    s.as_deref().map(|v| clean_text(v, max, multiline)).filter(|v| !v.is_empty())
}

fn clean_id_opt(s: &Option<String>, prefix: &str) -> Option<String> {
    s.clone().filter(|v| valid_id(v, prefix))
}

/// Outgoing free text: redacted, then capped.
fn outgoing(s: &str, max: usize) -> String {
    clean_text(&redact::redact(s), max, true)
}

/// A path as the server stores it: forward slashes, no leading `./`, project-relative
/// (never absolute, never climbing out). `None` when it cannot be expressed that way, so an
/// absolute local path never leaves the device (security.md #73).
pub fn normalize_rel_path(raw: &str) -> Option<String> {
    let mut p = raw.trim().replace('\\', "/");
    while let Some(rest) = p.strip_prefix("./") {
        p = rest.trim_start_matches('/').to_string();
    }
    let absolute = p.starts_with('/') || p.as_bytes().get(1) == Some(&b':');
    let bad_segment = p.split('/').any(|s| s.is_empty() || s == "." || s == "..");
    if p.is_empty() || absolute || bad_segment || p.chars().count() > MAX_PATH || p.chars().any(char::is_control) {
        return None;
    }
    Some(p)
}

// ------------------------------------------------------------------ shapes

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Owner {
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub display_name: Option<String>,
}

/// One agent of the project, on any member's device.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TeamAgent {
    pub agent_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub role: String,
    #[serde(default)]
    pub owner: Owner,
    /// Runs on this device (computed locally; the device id itself stays in Rust).
    #[serde(default)]
    pub this_device: bool,
    #[serde(default, skip_serializing)]
    pub device_id: String,
    #[serde(default, skip_serializing)]
    pub client_agent_id: String,
    /// The local agent behind a row of this device (computed locally; never read from the
    /// server as such). Lets the Team view open that agent's run.
    #[serde(default, skip_deserializing)]
    pub local_agent_id: Option<String>,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub current_task_id: Option<String>,
    #[serde(default)]
    pub current_run_id: Option<String>,
    /// The task it waits to take once what that task waits on is done (G6; servers before it
    /// do not send it).
    #[serde(default)]
    pub waiting_task_id: Option<String>,
    #[serde(default)]
    pub last_heartbeat_at: String,
}

impl TeamAgent {
    fn clean(mut self, device_id: &str) -> Option<Self> {
        if !valid_id(&self.agent_id, "agt_") {
            return None;
        }
        self.name = clean_text(&self.name, MAX_NAME, false);
        self.role = clean_text(&self.role, MAX_ROLE, false);
        self.owner.user_id = clean_text(&self.owner.user_id, MAX_SHORT, false);
        self.owner.display_name = clean_opt(&self.owner.display_name, MAX_NAME, false);
        self.device_id = clean_text(&self.device_id, MAX_SHORT, false);
        self.this_device = !device_id.is_empty() && self.device_id == device_id;
        self.client_agent_id = clean_text(&self.client_agent_id, MAX_SHORT, false);
        self.local_agent_id = (self.this_device && valid_opaque(&self.client_agent_id)).then(|| self.client_agent_id.clone());
        self.status = clean_text(&self.status, 32, false);
        self.current_task_id = clean_id_opt(&self.current_task_id, "task_");
        self.waiting_task_id = clean_id_opt(&self.waiting_task_id, "task_");
        self.current_run_id = clean_id_opt(&self.current_run_id, "run_");
        self.last_heartbeat_at = clean_text(&self.last_heartbeat_at, 40, false);
        Some(self)
    }
}

/// One server run. `handoff_note` holds the latest progress while running, the note for the
/// next agent once ended.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TeamRun {
    pub run_id: String,
    pub agent_id: String,
    pub task_id: String,
    #[serde(default)]
    pub status: String,
    #[serde(default, skip_serializing)]
    pub summary: Option<String>,
    #[serde(default, rename(serialize = "progress_note", deserialize = "handoff_note"))]
    pub handoff_note: Option<String>,
    #[serde(default, skip_serializing)]
    pub failure_message: Option<String>,
    #[serde(default)]
    pub continues_run_id: Option<String>,
    #[serde(default)]
    pub started_at: String,
    #[serde(default)]
    pub ended_at: Option<String>,
}

/// Run statuses that hand the task back to the queue (`handOff` in `agentRoutes.ts`).
pub const HANDOFF_STATUSES: [&str; 4] = ["handed_off", "abandoned", "failed", "cancelled"];
/// Most recent runs scanned for handoffs, and tasks fetched for titles (Team view).
const RECENT_RUNS: usize = 50;
const VIEW_TASKS: usize = 200;
const VIEW_MESSAGES: usize = 100;
const VIEW_CHANGESETS: usize = 100;

impl TeamRun {
    fn clean(mut self) -> Option<Self> {
        if !valid_id(&self.run_id, "run_") || !valid_id(&self.agent_id, "agt_") || !valid_id(&self.task_id, "task_") {
            return None;
        }
        self.status = clean_text(&self.status, 32, false);
        self.summary = clean_opt(&self.summary, MAX_NOTE, true);
        self.handoff_note = clean_opt(&self.handoff_note, MAX_NOTE, true);
        self.failure_message = clean_opt(&self.failure_message, MAX_NOTE, true);
        self.continues_run_id = clean_id_opt(&self.continues_run_id, "run_");
        self.started_at = clean_text(&self.started_at, 40, false);
        self.ended_at = clean_opt(&self.ended_at, 40, false);
        Some(self)
    }
}

/// Who a task is assigned to (`{ type, id }` in the server's task DTO).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Assignee {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
}

/// A task as the team sees it (subset of the server's task DTO).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TaskBrief {
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub priority: String,
    /// The work item this task is a subtask of (slice 6).
    #[serde(default)]
    pub parent_task_id: Option<String>,
    #[serde(default)]
    pub assignee: Option<Assignee>,
}

impl TaskBrief {
    fn clean(mut self) -> Option<Self> {
        if !valid_id(&self.task_id, "task_") {
            return None;
        }
        self.title = clean_text(&self.title, MAX_TITLE, false);
        self.status = clean_text(&self.status, 32, false);
        self.priority = clean_text(&self.priority, 16, false);
        self.parent_task_id = clean_id_opt(&self.parent_task_id, "task_");
        self.assignee = self.assignee.filter(|a| (a.kind == "agent" && valid_id(&a.id, "agt_")) || (a.kind == "human" && valid_id(&a.id, "usr_")));
        Some(self)
    }
}

// ------------------------------------------------------------------ shared work (slice 6)

/// An agent and its owner, as the server names them (teammate data).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct AgentPerson {
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub owner_user_id: String,
    #[serde(default)]
    pub owner_name: Option<String>,
}

impl AgentPerson {
    fn clean(self) -> Option<Self> {
        valid_id(&self.agent_id, "agt_").then(|| Self {
            name: clean_text(&self.name, MAX_NAME, false),
            owner_user_id: clean_text(&self.owner_user_id, MAX_SHORT, false),
            owner_name: clean_opt(&self.owner_name, MAX_NAME, false),
            agent_id: self.agent_id,
        })
    }

    /// `Bob's agent "API Agent"`
    pub fn phrase(&self) -> String {
        let name = if self.name.is_empty() { "an agent" } else { &self.name };
        match self.owner_name.as_deref() {
            Some(owner) => format!("{owner}'s agent \"{name}\""),
            None => format!("a teammate's agent \"{name}\""),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkItemRef {
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SiblingTask {
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub agent: Option<AgentPerson>,
}

/// A finished task the started one waits on, with what its run left behind.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UpstreamTask {
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub completed_by: Option<AgentPerson>,
    #[serde(default)]
    pub summary: Option<String>,
    #[serde(default)]
    pub files: Vec<String>,
    /// The run that finished it (none when a person marked it done).
    #[serde(default)]
    pub run_id: Option<String>,
    /// Slice 7: the code that run shared, if any.
    #[serde(default)]
    pub changeset: Option<UpstreamChangeset>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct UpstreamChangeset {
    pub changeset_id: String,
    #[serde(default)]
    pub file_count: u32,
    #[serde(default)]
    pub withheld_count: u32,
}

/// Slice 7: a changeset this task builds on (`work.changesets`), to apply in order before the
/// agent starts: upstream completed runs (oldest completion first), then the partial changes of
/// earlier runs of this same task that handed it off.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ChangesetRef {
    pub changeset_id: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub completed_by: Option<AgentPerson>,
    /// `complete | partial`
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub file_count: u32,
    #[serde(default)]
    pub withheld_count: u32,
    #[serde(default)]
    pub completed_at: Option<String>,
}

/// Most changesets kept from one work context (the server sends at most 20 + 20).
pub const MAX_WORK_CHANGESETS: usize = 40;

impl ChangesetRef {
    fn clean(self) -> Option<Self> {
        valid_id(&self.changeset_id, "chs_").then(|| Self {
            run_id: if valid_id(&self.run_id, "run_") { self.run_id } else { String::new() },
            task_id: if valid_id(&self.task_id, "task_") { self.task_id } else { String::new() },
            title: clean_text(&self.title, MAX_TITLE, false),
            completed_by: self.completed_by.and_then(AgentPerson::clean),
            kind: if self.kind == "partial" { "partial".into() } else { "complete".into() },
            file_count: self.file_count.min(1_000),
            withheld_count: self.withheld_count.min(1_000),
            completed_at: clean_opt(&self.completed_at, 40, false),
            changeset_id: self.changeset_id,
        })
    }

    /// `Bob's agent "API Agent"` (or "a teammate's agent").
    pub fn by(&self) -> String {
        self.completed_by.as_ref().map(AgentPerson::phrase).unwrap_or_else(|| "a teammate's agent".into())
    }
}

/// The shared work around a started task (`work` in the start response).
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct WorkContext {
    #[serde(default)]
    pub work_item: Option<WorkItemRef>,
    #[serde(default)]
    pub siblings: Vec<SiblingTask>,
    #[serde(default)]
    pub upstream: Vec<UpstreamTask>,
    /// Slice 7: the changesets to apply before the agent starts, in order.
    #[serde(default)]
    pub changesets: Vec<ChangesetRef>,
}

/// Most upstream tasks, siblings and files per upstream task kept from one response.
pub const MAX_UPSTREAM: usize = 20;
pub const MAX_SIBLINGS: usize = 50;
pub const MAX_UPSTREAM_FILES: usize = 50;
pub const MAX_WORK_DESCRIPTION: usize = 4_000;

impl WorkContext {
    fn clean(self) -> Self {
        Self {
            work_item: self.work_item.filter(|w| valid_id(&w.task_id, "task_")).map(|w| WorkItemRef {
                title: clean_text(&w.title, MAX_TITLE, false),
                description: clean_opt(&w.description, MAX_WORK_DESCRIPTION, true),
                status: clean_text(&w.status, 32, false),
                task_id: w.task_id,
            }),
            siblings: self
                .siblings
                .into_iter()
                .take(MAX_SIBLINGS)
                .filter(|s| valid_id(&s.task_id, "task_"))
                .map(|s| SiblingTask {
                    title: clean_text(&s.title, MAX_TITLE, false),
                    status: clean_text(&s.status, 32, false),
                    agent: s.agent.and_then(AgentPerson::clean),
                    task_id: s.task_id,
                })
                .collect(),
            upstream: self
                .upstream
                .into_iter()
                .take(MAX_UPSTREAM)
                .filter(|u| valid_id(&u.task_id, "task_"))
                .map(|u| UpstreamTask {
                    title: clean_text(&u.title, MAX_TITLE, false),
                    status: clean_text(&u.status, 32, false),
                    completed_by: u.completed_by.and_then(AgentPerson::clean),
                    summary: clean_opt(&u.summary, MAX_NOTE, true),
                    files: u.files.iter().take(MAX_UPSTREAM_FILES).filter_map(|f| normalize_rel_path(f)).collect(),
                    run_id: clean_id_opt(&u.run_id, "run_"),
                    changeset: u.changeset.filter(|c| valid_id(&c.changeset_id, "chs_")),
                    task_id: u.task_id,
                })
                .collect(),
            changesets: {
                let mut seen = std::collections::HashSet::new();
                self.changesets.into_iter().take(MAX_WORK_CHANGESETS).filter_map(ChangesetRef::clean).filter(|c| seen.insert(c.changeset_id.clone())).collect()
            },
        }
    }

    pub fn is_empty(&self) -> bool {
        self.work_item.is_none() && self.siblings.is_empty() && self.upstream.is_empty() && self.changesets.is_empty()
    }
}

// ------------------------------------------------------------------ changesets (slice 7)

/// A changed file someone did not share: path and a fixed reason (teammate data).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WithheldFile {
    pub path: String,
    pub reason: String,
}

/// One file of a teammate's changeset (`GET /changesets/{id}`), checked on arrival: texts are
/// capped and their hashes verified here. `problem` says why it must not be applied.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct IncomingFile {
    /// As the server sent it (checked by the apply step; shown cleaned).
    pub path: String,
    /// `create | modify | delete`
    pub op: String,
    pub base_text: Option<String>,
    pub after_text: Option<String>,
    pub base_sha256: Option<String>,
    pub after_sha256: Option<String>,
    pub size: u64,
    /// The server's flag, or this device's own rule (`changeset::is_exec_sensitive`).
    pub exec_sensitive: bool,
    #[serde(skip)]
    pub problem: Option<&'static str>,
}

/// A teammate's changeset, as this device received it.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct IncomingChangeset {
    pub changeset_id: String,
    pub run_id: String,
    pub task_id: String,
    pub work_task_id: Option<String>,
    pub kind: String,
    pub agent: Option<AgentPerson>,
    pub files: Vec<IncomingFile>,
    pub withheld: Vec<WithheldFile>,
    pub created_at: String,
}

#[derive(Deserialize)]
struct RawIncomingFile {
    #[serde(default)]
    path: String,
    #[serde(default)]
    op: String,
    #[serde(default)]
    base_text: Option<String>,
    #[serde(default)]
    after_text: Option<String>,
    #[serde(default)]
    base_sha256: Option<String>,
    #[serde(default)]
    after_sha256: Option<String>,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    exec_sensitive: bool,
}

#[derive(Deserialize)]
struct RawChangeset {
    changeset_id: String,
    #[serde(default)]
    run_id: String,
    #[serde(default)]
    task_id: String,
    #[serde(default)]
    work_task_id: Option<String>,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    agent: Option<AgentPerson>,
    #[serde(default)]
    files: Vec<RawIncomingFile>,
    #[serde(default)]
    withheld: Vec<WithheldFile>,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    file_count: u32,
    #[serde(default)]
    withheld_count: u32,
    #[serde(default)]
    expired: bool,
    #[serde(default)]
    expires_at: Option<String>,
}

fn clean_withheld(list: Vec<WithheldFile>) -> Vec<WithheldFile> {
    list.into_iter()
        .take(super::changeset::MAX_WITHHELD)
        .filter_map(|w| {
            let path = normalize_rel_path(&w.path)?;
            let reason = super::changeset::Withheld::parse(&w.reason).map(|r| r.as_str()).unwrap_or("other");
            Some(WithheldFile { path, reason: reason.into() })
        })
        .collect()
}

impl RawIncomingFile {
    fn clean(self) -> IncomingFile {
        use super::changeset::{is_exec_sensitive, safe_path, MAX_TEXT_BYTES};
        let hash = |s: &Option<String>| s.as_deref().filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit())).map(str::to_ascii_lowercase);
        let (base_sha256, after_sha256) = (hash(&self.base_sha256), hash(&self.after_sha256));
        let shape_ok = match self.op.as_str() {
            "create" => self.base_text.is_none() && self.after_text.is_some(),
            "modify" => self.base_text.is_some() && self.after_text.is_some(),
            "delete" => self.base_text.is_some() && self.after_text.is_none(),
            _ => false,
        };
        let too_large = [&self.base_text, &self.after_text].iter().any(|t| t.as_ref().is_some_and(|t| t.len() > MAX_TEXT_BYTES));
        // Verified here: a text that does not match the server's hash is never written.
        let mismatch = |text: &Option<String>, sha: &Option<String>| match (text, sha) {
            (Some(t), Some(h)) => crate::domains::team::sha256_hex(t) != *h,
            (Some(_), None) => true,
            _ => false,
        };
        let safe = safe_path(&self.path);
        let problem = if safe.is_none() {
            Some("unsafe_path")
        } else if !shape_ok {
            Some("malformed")
        } else if too_large {
            Some("too_large")
        } else if mismatch(&self.base_text, &base_sha256) || mismatch(&self.after_text, &after_sha256) {
            Some("sha_mismatch")
        } else {
            None
        };
        let path = safe.unwrap_or_else(|| clean_text(&self.path, MAX_PATH, false));
        let keep = |t: Option<String>| t.filter(|t| t.len() <= MAX_TEXT_BYTES);
        IncomingFile {
            exec_sensitive: self.exec_sensitive || is_exec_sensitive(&path),
            op: if ["create", "modify", "delete"].contains(&self.op.as_str()) { self.op } else { "modify".into() },
            base_text: keep(self.base_text),
            after_text: keep(self.after_text),
            base_sha256,
            after_sha256,
            size: self.size,
            problem,
            path,
        }
    }
}

/// Metadata of a changeset of the project (`GET /changesets`, Team view).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct ChangesetMeta {
    pub changeset_id: String,
    pub run_id: String,
    pub task_id: String,
    pub work_task_id: Option<String>,
    pub agent: Option<AgentPerson>,
    pub kind: String,
    pub file_count: u32,
    pub withheld_count: u32,
    pub withheld: Vec<WithheldFile>,
    pub created_at: String,
    pub expires_at: Option<String>,
    pub expired: bool,
    /// What this device did with it (filled in locally from `team_applied_changesets`).
    pub local: Option<LocalApply>,
}

/// This device's apply of a changeset, for the Team view.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LocalApply {
    /// `done | incomplete`
    pub status: String,
    pub applied: u32,
    pub merged: u32,
    pub already: u32,
    pub conflicts: u32,
    pub refused: u32,
    pub applied_at: i64,
}

impl RawChangeset {
    fn meta(self) -> Option<ChangesetMeta> {
        valid_id(&self.changeset_id, "chs_").then(|| ChangesetMeta {
            run_id: if valid_id(&self.run_id, "run_") { self.run_id } else { String::new() },
            task_id: if valid_id(&self.task_id, "task_") { self.task_id } else { String::new() },
            work_task_id: clean_id_opt(&self.work_task_id, "task_"),
            agent: self.agent.and_then(AgentPerson::clean),
            kind: if self.kind == "partial" { "partial".into() } else { "complete".into() },
            file_count: self.file_count.min(1_000),
            withheld_count: self.withheld_count.min(1_000),
            withheld: clean_withheld(self.withheld),
            created_at: clean_text(&self.created_at, 40, false),
            expires_at: clean_opt(&self.expires_at, 40, false),
            expired: self.expired,
            local: None,
            changeset_id: self.changeset_id,
        })
    }

    fn incoming(self) -> Option<IncomingChangeset> {
        if !valid_id(&self.changeset_id, "chs_") {
            return None;
        }
        Some(IncomingChangeset {
            run_id: if valid_id(&self.run_id, "run_") { self.run_id } else { String::new() },
            task_id: if valid_id(&self.task_id, "task_") { self.task_id } else { String::new() },
            work_task_id: clean_id_opt(&self.work_task_id, "task_"),
            kind: if self.kind == "partial" { "partial".into() } else { "complete".into() },
            agent: self.agent.and_then(AgentPerson::clean),
            files: self.files.into_iter().take(super::changeset::MAX_FILES).map(RawIncomingFile::clean).collect(),
            withheld: clean_withheld(self.withheld),
            created_at: clean_text(&self.created_at, 40, false),
            changeset_id: self.changeset_id,
        })
    }
}

/// What became of an upload.
#[derive(Debug, Clone, PartialEq)]
pub enum UploadResult {
    Shared { changeset_id: String, file_count: u32, withheld_count: u32 },
    /// This run already shared its changes (a retry after a lost answer).
    Exists { changeset_id: Option<String> },
    /// The project does not share agents' changes between devices.
    SharingOff,
    /// The run ended more than 24 h ago, or was handed off.
    RunNotActive,
    /// The server refused it (4xx): a file it will not take (`path`, `reason`), or paths the run
    /// did not claim (`unclaimed`).
    Refused { reason: String, path: Option<String>, unclaimed: Vec<String>, message: String },
}

/// Something a waiting task waits on.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WaitBlocker {
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub agent: Option<AgentPerson>,
}

/// A task this agent could take once what it waits on is done (`waiting_on` of next-task).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WaitingTask {
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub waits_on: Vec<WaitBlocker>,
}

impl WaitingTask {
    fn clean(self) -> Option<Self> {
        valid_id(&self.task_id, "task_").then(|| Self {
            title: clean_text(&self.title, MAX_TITLE, false),
            waits_on: self
                .waits_on
                .into_iter()
                .take(20)
                .filter(|b| valid_id(&b.task_id, "task_"))
                .map(|b| WaitBlocker { title: clean_text(&b.title, MAX_TITLE, false), status: clean_text(&b.status, 32, false), agent: b.agent.and_then(AgentPerson::clean), task_id: b.task_id })
                .collect(),
            task_id: self.task_id,
        })
    }
}

/// What `next-task` gave an agent.
#[derive(Debug, Clone, PartialEq)]
pub enum NextTask {
    Started(StartedRun),
    /// Nothing is ready, but these tasks will be once what they wait on is done.
    Waiting(Vec<WaitingTask>),
    Nothing,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct MessageFrom {
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub agent_id: Option<String>,
    #[serde(default)]
    pub agent_name: Option<String>,
    #[serde(default)]
    pub user_id: String,
    #[serde(default)]
    pub user_name: Option<String>,
}

/// A note between agents, or from a person to agents, about shared work (teammate data).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TeamMessage {
    pub message_id: String,
    #[serde(default)]
    pub from: MessageFrom,
    #[serde(default)]
    pub to_agent: Option<AgentPerson>,
    #[serde(default)]
    pub work_task_id: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub message_type: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub delivered_at: Option<String>,
    #[serde(default)]
    pub created_at: String,
}

/// Server limit on a message body.
pub const MAX_MESSAGE: usize = 2_000;
pub const MESSAGE_TYPES: [&str; 4] = ["note", "question", "answer", "dependency_notice"];

impl TeamMessage {
    fn clean(mut self) -> Option<Self> {
        if !valid_id(&self.message_id, "msg_") {
            return None;
        }
        self.from.kind = if self.from.kind == "agent" { "agent".into() } else { "human".into() };
        self.from.agent_id = clean_id_opt(&self.from.agent_id, "agt_");
        self.from.agent_name = clean_opt(&self.from.agent_name, MAX_NAME, false);
        self.from.user_id = clean_text(&self.from.user_id, MAX_SHORT, false);
        self.from.user_name = clean_opt(&self.from.user_name, MAX_NAME, false);
        self.to_agent = self.to_agent.and_then(AgentPerson::clean);
        self.work_task_id = clean_id_opt(&self.work_task_id, "task_");
        self.task_id = clean_id_opt(&self.task_id, "task_");
        self.message_type = if MESSAGE_TYPES.contains(&self.message_type.as_str()) { self.message_type } else { "note".into() };
        self.body = clean_text(&self.body, MAX_MESSAGE, true);
        self.delivered_at = clean_opt(&self.delivered_at, 40, false);
        self.created_at = clean_text(&self.created_at, 40, false);
        (!self.body.is_empty()).then_some(self)
    }

    /// `Bob's agent "API Agent"`, or the person's name.
    pub fn sender(&self) -> String {
        let owner = self.from.user_name.as_deref().unwrap_or("a teammate");
        match (self.from.kind.as_str(), self.from.agent_name.as_deref()) {
            ("agent", Some(name)) => format!("{owner}'s agent \"{name}\""),
            ("agent", None) => format!("{owner}'s agent"),
            _ => owner.to_string(),
        }
    }
}

#[derive(Deserialize)]
struct RawReceived {
    #[serde(default)]
    messages: Vec<Value>,
    #[serde(default)]
    cursor: Option<String>,
}

/// New messages for an agent, and where to continue from.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Received {
    pub messages: Vec<TeamMessage>,
    pub cursor: Option<String>,
}

/// One subtask an agent or a person proposes.
#[derive(Debug, Clone, PartialEq)]
pub struct NewSubtask {
    pub title: String,
    pub description: String,
    pub depends_on: Vec<DependsOn>,
    /// People only: keep it for one agent of the project.
    pub assignee_agent_id: Option<String>,
    /// Slice 8: what an agent needs to take it (from [`TASK_CAPABILITIES`]); empty = any agent.
    pub required_capabilities: Vec<String>,
}

/// What a new subtask waits on: a task of the project, or an earlier entry (0-based) of the same list.
#[derive(Debug, Clone, PartialEq)]
pub enum DependsOn {
    Task(String),
    Earlier(usize),
}

/// Most subtasks per call (the server's limit).
pub const MAX_SUBTASKS: usize = 10;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct AgentRef {
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub name: String,
}

/// What the previous agent left on a task (`latestHandoff`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Handoff {
    pub from_run_id: String,
    #[serde(default)]
    pub from_agent: AgentRef,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
}

impl Handoff {
    fn clean(mut self) -> Option<Self> {
        if !valid_id(&self.from_run_id, "run_") {
            return None;
        }
        self.from_agent.agent_id = if valid_id(&self.from_agent.agent_id, "agt_") { self.from_agent.agent_id } else { String::new() };
        self.from_agent.name = clean_text(&self.from_agent.name, MAX_NAME, false);
        self.status = clean_text(&self.status, 32, false);
        self.note = clean_opt(&self.note, MAX_NOTE, true);
        self.ended_at = clean_opt(&self.ended_at, 40, false);
        Some(self)
    }
}

/// A dependency that still blocks the started task.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BlockedBy {
    pub dependency_id: String,
    pub task_id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub status: String,
}

impl BlockedBy {
    fn clean(mut self) -> Option<Self> {
        if !valid_id(&self.dependency_id, "dep_") || !valid_id(&self.task_id, "task_") {
            return None;
        }
        self.title = clean_text(&self.title, MAX_TITLE, false);
        self.status = clean_text(&self.status, 32, false);
        Some(self)
    }
}

/// `POST /agent-runs` and `POST /agents/:id/next-task`.
#[derive(Debug, Clone, PartialEq)]
pub struct StartedRun {
    pub run: TeamRun,
    pub task: TaskBrief,
    pub handoff: Option<Handoff>,
    pub blocked_by: Vec<BlockedBy>,
    /// The shared work around the task (slice 6); `None` from an older server.
    pub work: Option<WorkContext>,
}

#[derive(Deserialize)]
struct RawStarted {
    run: Option<TeamRun>,
    task: Option<TaskBrief>,
    #[serde(default)]
    handoff: Option<Handoff>,
    #[serde(default)]
    blocked_by: Vec<BlockedBy>,
    #[serde(default)]
    work: Option<Value>,
    #[serde(default)]
    waiting_on: Vec<Value>,
}

/// A claim this agent now holds.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct FileClaim {
    pub claim_id: String,
    #[serde(default)]
    pub resource_key: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub expires_at: String,
}

/// Who holds a file another agent wanted (409 `reason: "claimed"`).
#[derive(Debug, Clone, Default, Deserialize, PartialEq)]
pub struct ClaimConflict {
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub agent_name: String,
    #[serde(default)]
    pub owner_user_id: String,
    #[serde(default)]
    pub owner_name: Option<String>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub task_title: Option<String>,
}

impl ClaimConflict {
    fn clean(mut self) -> Self {
        self.agent_id = if valid_id(&self.agent_id, "agt_") { self.agent_id } else { String::new() };
        self.agent_name = clean_text(&self.agent_name, MAX_NAME, false);
        self.owner_user_id = clean_text(&self.owner_user_id, MAX_SHORT, false);
        self.owner_name = clean_opt(&self.owner_name, MAX_NAME, false);
        self.task_id = clean_id_opt(&self.task_id, "task_");
        self.task_title = clean_opt(&self.task_title, MAX_TITLE, false);
        self
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ClaimAgent {
    #[serde(default)]
    pub agent_id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub owner_user_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClaimTask {
    pub task_id: String,
    #[serde(default)]
    pub title: Option<String>,
}

/// An active claim of the project (`GET /claims`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ClaimInfo {
    pub claim_id: String,
    pub resource_key: String,
    #[serde(default)]
    pub agent: ClaimAgent,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub task: Option<ClaimTask>,
    #[serde(default)]
    pub expires_at: String,
}

impl ClaimInfo {
    fn clean(mut self) -> Option<Self> {
        if !valid_id(&self.claim_id, "clm_") || !valid_id(&self.agent.agent_id, "agt_") {
            return None;
        }
        self.resource_key = normalize_rel_path(&self.resource_key)?;
        self.agent.name = clean_text(&self.agent.name, MAX_NAME, false);
        self.agent.owner_user_id = clean_text(&self.agent.owner_user_id, MAX_SHORT, false);
        self.run_id = if valid_id(&self.run_id, "run_") { self.run_id } else { String::new() };
        self.task = self.task.filter(|t| valid_id(&t.task_id, "task_")).map(|t| ClaimTask { title: clean_opt(&t.title, MAX_TITLE, false), ..t });
        self.expires_at = clean_text(&self.expires_at, 40, false);
        Some(self)
    }
}

#[derive(Deserialize)]
struct RawRef {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    id: String,
}

#[derive(Deserialize)]
struct RawDependency {
    dependency_id: String,
    source: RawRef,
    target: RawRef,
    #[serde(default)]
    dependency_type: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    target_status: Option<String>,
}

/// "`source_task_id` waits on `target_task_id`".
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TeamDependency {
    pub dependency_id: String,
    pub source_task_id: String,
    pub target_task_id: String,
    pub dependency_type: String,
    /// `pending | satisfied`
    pub status: String,
    pub target_status: Option<String>,
}

impl RawDependency {
    fn clean(self) -> Option<TeamDependency> {
        let ok = valid_id(&self.dependency_id, "dep_")
            && self.source.kind == "task"
            && self.target.kind == "task"
            && valid_id(&self.source.id, "task_")
            && valid_id(&self.target.id, "task_");
        ok.then(|| TeamDependency {
            dependency_id: self.dependency_id,
            source_task_id: self.source.id,
            target_task_id: self.target.id,
            dependency_type: clean_text(&self.dependency_type, 16, false),
            status: if self.status == "satisfied" { "satisfied".into() } else { "pending".into() },
            target_status: clean_opt(&self.target_status, 32, false),
        })
    }
}

/// Everything the team is doing in one project (for the model and the Team view).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TeamStatus {
    pub project_id: String,
    pub agents: Vec<TeamAgent>,
    /// Running runs only.
    pub runs: Vec<TeamRun>,
    pub claims: Vec<ClaimInfo>,
    pub dependencies: Vec<TeamDependency>,
    pub ready_tasks: Vec<TaskBrief>,
    /// Recent runs that ended without finishing their task, newest first, with the note left
    /// for the next agent (Team view only; empty for the model's `team_status`).
    pub handoffs: Vec<TeamRun>,
    /// Recent tasks of any status, so the Team view can name current, blocked and handed-off
    /// work (Team view only).
    pub tasks: Vec<TaskBrief>,
    /// Recent messages between agents (and from people to agents), newest first (Team view only).
    pub messages: Vec<TeamMessage>,
    /// Slice 7: recent changesets of the project (metadata), newest first, with what this device
    /// did with each (Team view only).
    pub changesets: Vec<ChangesetMeta>,
}

impl TeamStatus {
    fn title_of(&self, task_id: &str) -> Option<&str> {
        self.ready_tasks
            .iter()
            .find(|t| t.task_id == task_id)
            .map(|t| t.title.as_str())
            .or_else(|| self.claims.iter().filter_map(|c| c.task.as_ref()).find(|t| t.task_id == task_id).and_then(|t| t.title.as_deref()))
    }

    fn owner_of(&self, agent_id: &str) -> Option<&str> {
        self.agents.iter().find(|a| a.agent_id == agent_id).and_then(|a| a.owner.display_name.as_deref())
    }

    fn task_label(&self, task_id: &str) -> String {
        match self.title_of(task_id) {
            Some(t) if !t.is_empty() => format!("\"{t}\""),
            _ => task_id.to_string(),
        }
    }

    /// Plain-text summary. Every name, title and note in it is teammate data: callers wrap it
    /// as untrusted content before it reaches a model.
    pub fn describe(&self, me: Option<&str>) -> String {
        let mut lines = vec!["Agents:".to_string()];
        if self.agents.is_empty() {
            lines.push("- none registered".into());
        }
        for a in &self.agents {
            let owner = a.owner.display_name.as_deref().unwrap_or("a teammate");
            let task = a.current_task_id.as_deref().map(|t| format!("; task {}", self.task_label(t))).unwrap_or_default();
            let you = if me == Some(a.agent_id.as_str()) { " (you)" } else { "" };
            let device = if a.this_device { ", this device" } else { "" };
            lines.push(format!("- {} (owner: {owner}{device}){you}: {}{}{task}; agent id {}", a.name, a.status, if a.online { "" } else { ", offline" }, a.agent_id));
        }
        lines.push("Files being edited (claimed):".into());
        if self.claims.is_empty() {
            lines.push("- none".into());
        }
        for c in &self.claims {
            let owner = self.owner_of(&c.agent.agent_id).unwrap_or("a teammate");
            let task = c.task.as_ref().map(|t| format!(", task {}", t.title.as_deref().map(|x| format!("\"{x}\"")).unwrap_or_else(|| t.task_id.clone()))).unwrap_or_default();
            lines.push(format!("- {} by {} (owner: {owner}{task})", c.resource_key, c.agent.name));
        }
        let pending: Vec<&TeamDependency> = self.dependencies.iter().filter(|d| d.status == "pending").collect();
        lines.push("Blocked tasks (waiting on another task):".into());
        if pending.is_empty() {
            lines.push("- none".into());
        }
        for d in &pending {
            let status = d.target_status.as_deref().unwrap_or("unknown");
            lines.push(format!("- {} waits on {} ({status})", self.task_label(&d.source_task_id), self.task_label(&d.target_task_id)));
        }
        let blocked: std::collections::HashSet<&str> = pending.iter().map(|d| d.source_task_id.as_str()).collect();
        let ready: Vec<&TaskBrief> = self.ready_tasks.iter().filter(|t| !blocked.contains(t.task_id.as_str())).collect();
        lines.push("Ready tasks (nobody is working on them):".into());
        if ready.is_empty() {
            lines.push("- none".into());
        }
        for t in ready {
            lines.push(format!("- \"{}\" ({}, {})", t.title, t.priority, t.task_id));
        }
        lines.join("\n")
    }
}

// ------------------------------------------------------------------ errors

/// A coordination call that did not succeed.
#[derive(Debug, Clone, PartialEq)]
pub enum TeamError {
    /// Network failure, no usable session, or a server error (5xx). Writes fail closed on it.
    Unavailable(String),
    /// Another live agent holds the file.
    Claimed(ClaimConflict),
    /// Another live agent, or a person, is working on the task.
    TaskTaken { holder: Option<String> },
    /// Our server run is no longer running (handed off after missed heartbeats, or finished).
    RunNotActive,
    /// The server says this agent already has a running run (`agent_busy`), with its id.
    AgentBusy { run_id: String },
    /// The server refused the request (4xx); the message is cleaned server text.
    Rejected { status: u16, code: String, message: String },
    /// The response did not have the expected shape.
    InvalidResponse(&'static str),
    /// A path that is not project-relative (never sent to the server).
    InvalidPath,
}

impl TeamError {
    /// Short machine-readable reason (audit metadata).
    pub fn reason(&self) -> &'static str {
        match self {
            TeamError::Unavailable(_) => "unavailable",
            TeamError::Claimed(_) => "claimed",
            TeamError::TaskTaken { .. } => "task_taken",
            TeamError::RunNotActive => "run_not_active",
            TeamError::AgentBusy { .. } => "agent_busy",
            TeamError::Rejected { .. } => "rejected",
            TeamError::InvalidResponse(_) => "invalid_response",
            TeamError::InvalidPath => "invalid_path",
        }
    }
}

impl std::fmt::Display for TeamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            TeamError::Unavailable(m) => write!(f, "The CONFLUX server could not be reached ({m})."),
            TeamError::Claimed(c) => write!(f, "{} is editing this file.", if c.agent_name.is_empty() { "Another agent" } else { &c.agent_name }),
            TeamError::TaskTaken { holder: Some(h) } => write!(f, "{h} is already working on this task."),
            TeamError::TaskTaken { holder: None } => write!(f, "Someone is already working on this task."),
            TeamError::RunNotActive => write!(f, "The team server no longer considers this run active."),
            TeamError::AgentBusy { .. } => write!(f, "This agent is already running another task."),
            TeamError::Rejected { status, message, .. } => write!(f, "The team server refused the request ({status}): {message}"),
            TeamError::InvalidResponse(what) => write!(f, "The team server sent an unexpected {what}."),
            TeamError::InvalidPath => write!(f, "The path is not project-relative."),
        }
    }
}

fn reason_of(res: &ApiResponse) -> Option<&str> {
    res.error.as_ref().and_then(|e| e.details.get("reason")).and_then(Value::as_str)
}

/// Maps a non-2xx response to a [`TeamError`].
fn error_of(res: &ApiResponse) -> TeamError {
    let message = res.error.as_ref().map(|e| clean_text(&e.message, 300, false)).unwrap_or_default();
    let code = res.error.as_ref().map(|e| clean_text(&e.code, 40, false)).unwrap_or_default();
    match (res.status, reason_of(res)) {
        (409, Some("claimed")) => {
            let holder = res.error.as_ref().and_then(|e| e.details.get("holder")).cloned().unwrap_or(Value::Null);
            TeamError::Claimed(serde_json::from_value::<ClaimConflict>(holder).unwrap_or_default().clean())
        }
        (409, Some("task_taken")) => {
            let name = res.error.as_ref().and_then(|e| e.details.pointer("/holder/name")).and_then(Value::as_str).map(|n| clean_text(n, MAX_NAME, false));
            TeamError::TaskTaken { holder: name.filter(|n| !n.is_empty()) }
        }
        (409, Some("run_not_active")) => TeamError::RunNotActive,
        (409, Some("agent_busy")) => match res.error.as_ref().and_then(|e| e.details.get("run_id")).and_then(Value::as_str).filter(|r| valid_id(r, "run_")) {
            Some(run_id) => TeamError::AgentBusy { run_id: run_id.to_string() },
            None => TeamError::Rejected { status: 409, code, message },
        },
        (status, _) if status >= 500 || status == 0 => TeamError::Unavailable(format!("server error {status}")),
        (status, _) => TeamError::Rejected { status, code, message },
    }
}

fn parse<T: DeserializeOwned>(value: Value, what: &'static str) -> Result<T, TeamError> {
    serde_json::from_value(value).map_err(|_| TeamError::InvalidResponse(what))
}

fn parse_list<T: DeserializeOwned>(value: Value, what: &'static str) -> Result<Vec<T>, TeamError> {
    let Value::Array(items) = value else { return Err(TeamError::InvalidResponse(what)) };
    // Malformed rows are dropped rather than failing the whole list.
    Ok(items.into_iter().take(MAX_ROWS).filter_map(|v| serde_json::from_value(v).ok()).collect())
}

// ------------------------------------------------------------------ client

/// One check a run ran before finishing (G8), and whether it passed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunCheck {
    pub task_type: String,
    pub passed: bool,
}

impl RunCheck {
    /// The check types the server accepts (`agentRoutes.ts` `runChecks`).
    pub const KNOWN: [&'static str; 4] = ["typecheck", "test", "lint", "build"];
    /// At most this many are sent.
    pub const MAX: usize = 8;
}

/// How a run ends on the server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinishOutcome {
    Completed,
    Failed,
    Cancelled,
    Handoff,
}

impl FinishOutcome {
    fn as_str(self) -> &'static str {
        match self {
            FinishOutcome::Completed => "completed",
            FinishOutcome::Failed => "failed",
            FinishOutcome::Cancelled => "cancelled",
            FinishOutcome::Handoff => "handoff",
        }
    }
}

/// What a new run works on.
#[derive(Debug, Clone, Copy)]
pub enum RunTarget<'a> {
    /// An existing task of the shared project (picks up its handoff note).
    Task(&'a str),
    /// A new task created for this run.
    New { title: &'a str, description: &'a str },
}

/// The coordination API of one shared project, as this device.
#[derive(Clone)]
pub struct TeamClient {
    api: Arc<dyn Api>,
    project_id: String,
    device_id: String,
    /// Whether the server has the combined `GET /team/view` route (shared per session).
    view_route: Arc<ViewRoute>,
}

impl TeamClient {
    pub fn new(api: Arc<dyn Api>, project_id: &str, device_id: &str) -> Result<Self, TeamError> {
        if !valid_id(project_id, "proj_") {
            return Err(TeamError::Rejected { status: 400, code: "VALIDATION_ERROR".into(), message: "Invalid shared project id.".into() });
        }
        Ok(Self { api, project_id: project_id.into(), device_id: device_id.into(), view_route: Arc::default() })
    }

    /// Shares what is known about the server's combined Team route with other clients of the
    /// same session, so an older server is asked once, not on every refresh.
    pub fn with_view_route(mut self, view_route: Arc<ViewRoute>) -> Self {
        self.view_route = view_route;
        self
    }

    pub fn project_id(&self) -> &str {
        &self.project_id
    }

    async fn call(&self, method: &str, suffix: &str, body: Option<Value>) -> Result<ApiResponse, TeamError> {
        let route = format!("/projects/{}{suffix}", self.project_id);
        // A fresh key per mutation: harmless where the route ignores it, safe where it does not.
        let headers = if method == "POST" { vec![("idempotency-key".to_string(), format!("team-{}", uuid::Uuid::new_v4()))] } else { vec![] };
        // `Err` carries no secret (the auth layer's own messages), but stays short.
        self.api.request(method, &route, body, headers).await.map_err(|e| TeamError::Unavailable(clean_text(&e, 200, false)))
    }

    pub(super) async fn ok_data(&self, method: &str, suffix: &str, body: Option<Value>) -> Result<Value, TeamError> {
        let res = self.call(method, suffix, body).await?;
        if (200..300).contains(&res.status) { Ok(res.data) } else { Err(error_of(&res)) }
    }

    fn check(id: &str, prefix: &str) -> Result<(), TeamError> {
        if valid_id(id, prefix) { Ok(()) } else { Err(TeamError::InvalidResponse("id")) }
    }

    /// Registers (or refreshes) a local agent; idempotent per member + device + local id.
    /// `capabilities`: what the agent may do on this device (slice 8), so the server only offers
    /// it tasks it can do. Sent on every registration (well-formed entries only, at most 16).
    pub async fn register_agent(&self, client_agent_id: &str, name: &str, role: &str, capabilities: &[String]) -> Result<TeamAgent, TeamError> {
        let client_agent_id = if valid_opaque(client_agent_id) { client_agent_id.to_string() } else { format!("local-{}", &crate::domains::team::sha256_hex(client_agent_id)[..32]) };
        let name = Some(clean_text(name, MAX_NAME, false)).filter(|n| !n.is_empty()).unwrap_or_else(|| "Agent".into());
        let role = Some(clean_text(role, MAX_ROLE, false)).filter(|r| !r.is_empty()).unwrap_or_else(|| "general".into());
        let body = json!({ "client_agent_id": client_agent_id, "device_id": self.device_id, "name": name, "role": role, "capabilities": declared_capabilities(capabilities) });
        let data = self.ok_data("POST", "/agents", Some(body)).await?;
        parse::<TeamAgent>(data, "agent")?.clean(&self.device_id).ok_or(TeamError::InvalidResponse("agent"))
    }

    /// Opens a server run for `agent_id`, bound to an existing task or a new one.
    pub async fn start_run(&self, agent_id: &str, target: RunTarget<'_>) -> Result<StartedRun, TeamError> {
        self.start_run_keyed(agent_id, target, &format!("team-{}", uuid::Uuid::new_v4())).await
    }

    /// [`Self::start_run`] with the caller's idempotency key: a retry with the same key after a
    /// lost answer gets the same run back from the server (no second task for a new title).
    pub async fn start_run_keyed(&self, agent_id: &str, target: RunTarget<'_>, idempotency_key: &str) -> Result<StartedRun, TeamError> {
        Self::check(agent_id, "agt_")?;
        if !valid_opaque(idempotency_key) {
            return Err(Self::invalid("Invalid idempotency key.".into()));
        }
        let body = match target {
            RunTarget::Task(task_id) => {
                Self::check(task_id, "task_")?;
                json!({ "agent_id": agent_id, "task_id": task_id })
            }
            RunTarget::New { title, description } => {
                let title = Some(outgoing(title, MAX_TITLE).replace('\n', " ")).filter(|t| !t.trim().is_empty()).unwrap_or_else(|| "Agent task".into());
                let mut body = json!({ "agent_id": agent_id, "title": title });
                if !description.trim().is_empty() {
                    body["description"] = json!(outgoing(description, MAX_DESCRIPTION));
                }
                body
            }
        };
        let route = format!("/projects/{}/agent-runs", self.project_id);
        let headers = vec![("idempotency-key".to_string(), idempotency_key.to_string())];
        let res = self.api.request("POST", &route, Some(body), headers).await.map_err(|e| TeamError::Unavailable(clean_text(&e, 200, false)))?;
        if !(200..300).contains(&res.status) {
            return Err(error_of(&res));
        }
        Self::started(res.data)?.ok_or(TeamError::InvalidResponse("run"))
    }

    fn started(data: Value) -> Result<Option<StartedRun>, TeamError> {
        Ok(match Self::next(data)? {
            NextTask::Started(s) => Some(s),
            NextTask::Waiting(_) | NextTask::Nothing => None,
        })
    }

    fn next(data: Value) -> Result<NextTask, TeamError> {
        let raw: RawStarted = parse(data, "run")?;
        let (Some(run), Some(task)) = (raw.run, raw.task) else {
            let waiting: Vec<WaitingTask> =
                raw.waiting_on.into_iter().take(MAX_ROWS).filter_map(|v| serde_json::from_value::<WaitingTask>(v).ok()).filter_map(WaitingTask::clean).collect();
            return Ok(if waiting.is_empty() { NextTask::Nothing } else { NextTask::Waiting(waiting) });
        };
        let run = run.clean().ok_or(TeamError::InvalidResponse("run"))?;
        let task = task.clean().ok_or(TeamError::InvalidResponse("task"))?;
        Ok(NextTask::Started(StartedRun {
            run,
            task,
            handoff: raw.handoff.and_then(Handoff::clean),
            blocked_by: raw.blocked_by.into_iter().take(MAX_ROWS).filter_map(BlockedBy::clean).collect(),
            // A malformed work block is dropped, not fatal: the run works without it.
            work: raw.work.and_then(|w| serde_json::from_value::<WorkContext>(w).ok()).map(WorkContext::clean),
        }))
    }

    /// Ends a run. Anything but `Completed` hands the task back to the queue with the note.
    pub async fn finish_run(&self, run_id: &str, outcome: FinishOutcome, summary: Option<&str>, handoff_note: Option<&str>) -> Result<TeamRun, TeamError> {
        self.finish_run_with_checks(run_id, outcome, summary, handoff_note, &[]).await
    }

    /// [`Self::finish_run`], with the checks the run ran before finishing (G8). Teammates read
    /// them on `task.completed` ("#n verified" only when every check that ran passed). Only
    /// checks that ran are ever sent; none is sent as no field (nothing claimed).
    pub async fn finish_run_with_checks(
        &self,
        run_id: &str,
        outcome: FinishOutcome,
        summary: Option<&str>,
        handoff_note: Option<&str>,
        checks: &[RunCheck],
    ) -> Result<TeamRun, TeamError> {
        Self::check(run_id, "run_")?;
        let mut body = json!({ "outcome": outcome.as_str() });
        let checks: Vec<Value> = checks
            .iter()
            .filter(|c| RunCheck::KNOWN.contains(&c.task_type.as_str()))
            .take(RunCheck::MAX)
            .map(|c| json!({ "task_type": c.task_type, "passed": c.passed }))
            .collect();
        if !checks.is_empty() {
            body["checks"] = Value::Array(checks);
        }
        if let Some(s) = summary.map(|s| outgoing(s, MAX_NOTE)).filter(|s| !s.is_empty()) {
            body["summary"] = json!(s);
        }
        if let Some(n) = handoff_note.map(|n| outgoing(n, MAX_NOTE)).filter(|n| !n.is_empty()) {
            body["handoff_note"] = json!(n);
        }
        let data = self.ok_data("POST", &format!("/agent-runs/{run_id}/finish"), Some(body)).await?;
        parse::<TeamRun>(data, "run")?.clean().ok_or(TeamError::InvalidResponse("run"))
    }

    /// Claims a file for the run. A live claim by another agent is [`TeamError::Claimed`].
    pub async fn claim_file(&self, agent_id: &str, run_id: &str, path: &str) -> Result<FileClaim, TeamError> {
        Self::check(agent_id, "agt_")?;
        Self::check(run_id, "run_")?;
        let key = normalize_rel_path(path).ok_or(TeamError::InvalidPath)?;
        let body = json!({ "agent_id": agent_id, "run_id": run_id, "resource_type": "file", "resource_key": key });
        let data = self.ok_data("POST", "/claims", Some(body)).await?;
        let claim: FileClaim = parse(data, "claim")?;
        if !valid_id(&claim.claim_id, "clm_") {
            return Err(TeamError::InvalidResponse("claim"));
        }
        Ok(FileClaim { resource_key: key, run_id: run_id.into(), expires_at: clean_text(&claim.expires_at, 40, false), ..claim })
    }

    pub async fn release_claim(&self, claim_id: &str) -> Result<(), TeamError> {
        Self::check(claim_id, "clm_")?;
        self.ok_data("POST", &format!("/claims/{claim_id}/release"), None).await.map(|_| ())
    }

    /// Liveness + latest progress (kept on the run so a handoff carries it). Extends claims.
    pub async fn heartbeat(&self, agent_id: &str, progress_note: Option<&str>, status: Option<&str>) -> Result<(), TeamError> {
        Self::check(agent_id, "agt_")?;
        let mut body = json!({});
        if let Some(n) = progress_note {
            body["progress_note"] = json!(outgoing(n, MAX_NOTE));
        }
        if let Some(s) = status.filter(|s| matches!(*s, "working" | "waiting" | "verifying" | "blocked")) {
            body["status"] = json!(s);
        }
        self.ok_data("POST", &format!("/agents/{agent_id}/heartbeat"), Some(body)).await.map(|_| ())
    }

    /// "Still here" for an agent between runs (no status, no note): the server keeps it live
    /// (idle) and answers with the agent as it sees it.
    pub async fn idle_heartbeat(&self, agent_id: &str) -> Result<TeamAgent, TeamError> {
        Self::check(agent_id, "agt_")?;
        let data = self.ok_data("POST", &format!("/agents/{agent_id}/heartbeat"), Some(json!({}))).await?;
        let agent = parse::<TeamAgent>(data, "agent")?.clean(&self.device_id).ok_or(TeamError::InvalidResponse("agent"))?;
        if agent.agent_id != agent_id {
            return Err(TeamError::InvalidResponse("agent"));
        }
        Ok(agent)
    }

    /// Takes the next ready task whose dependencies are done (`None` = nothing ready).
    pub async fn next_task(&self, agent_id: &str) -> Result<Option<StartedRun>, TeamError> {
        Ok(match self.next_task_or_wait(agent_id).await? {
            NextTask::Started(s) => Some(s),
            NextTask::Waiting(_) | NextTask::Nothing => None,
        })
    }

    /// [`Self::next_task`], also saying what the agent could take once its dependencies finish.
    pub async fn next_task_or_wait(&self, agent_id: &str) -> Result<NextTask, TeamError> {
        Self::check(agent_id, "agt_")?;
        let data = self.ok_data("POST", &format!("/agents/{agent_id}/next-task"), None).await?;
        Self::next(data)
    }

    fn invalid(message: String) -> TeamError {
        TeamError::Rejected { status: 400, code: "VALIDATION_ERROR".into(), message }
    }

    /// A new work item: a backlog task whose subtasks are the work agents take.
    pub async fn create_work_item(&self, title: &str, description: &str) -> Result<TaskBrief, TeamError> {
        let title = outgoing(title, MAX_TITLE).replace('\n', " ");
        if title.trim().is_empty() {
            return Err(Self::invalid("A work item needs a title.".into()));
        }
        let mut body = json!({ "title": title, "status": "backlog" });
        if !description.trim().is_empty() {
            body["description"] = json!(outgoing(description, MAX_DESCRIPTION));
        }
        let data = self.ok_data("POST", "/tasks", Some(body)).await?;
        parse::<TaskBrief>(data, "task")?.clean().ok_or(TeamError::InvalidResponse("task"))
    }

    /// Adds subtasks to `parent_task_id`, waiting on each other as given. `agent_id`: the
    /// caller's agent proposing them for the task it runs (the server checks both).
    pub async fn create_subtasks(&self, parent_task_id: &str, agent_id: Option<&str>, subtasks: &[NewSubtask]) -> Result<Vec<TaskBrief>, TeamError> {
        Self::check(parent_task_id, "task_")?;
        if let Some(a) = agent_id {
            Self::check(a, "agt_")?;
        }
        if subtasks.is_empty() || subtasks.len() > MAX_SUBTASKS {
            return Err(Self::invalid(format!("Add between 1 and {MAX_SUBTASKS} subtasks at a time.")));
        }
        let mut list = Vec::new();
        for (i, s) in subtasks.iter().enumerate() {
            let title = outgoing(&s.title, MAX_TITLE).replace('\n', " ");
            if title.trim().is_empty() {
                return Err(Self::invalid(format!("Subtask {} needs a title.", i + 1)));
            }
            let mut depends = Vec::new();
            for d in &s.depends_on {
                match d {
                    DependsOn::Task(id) if valid_id(id, "task_") => depends.push(json!(id)),
                    DependsOn::Task(_) => return Err(Self::invalid(format!("Subtask {} waits on an invalid task id.", i + 1))),
                    DependsOn::Earlier(n) if *n < i => depends.push(json!(n)),
                    DependsOn::Earlier(_) => return Err(Self::invalid(format!("Subtask {} can only wait on subtasks listed before it.", i + 1))),
                }
            }
            let mut item = json!({ "title": title, "depends_on": depends });
            let description = outgoing(&s.description, 4_000);
            if !description.is_empty() {
                item["description"] = json!(description);
            }
            if let Some(a) = &s.assignee_agent_id {
                Self::check(a, "agt_")?;
                item["assignee_agent_id"] = json!(a);
            }
            if !s.required_capabilities.is_empty() {
                let mut req = s.required_capabilities.clone();
                req.sort();
                req.dedup();
                if req.len() > MAX_TASK_REQUIREMENTS || req.iter().any(|c| !TASK_CAPABILITIES.contains(&c.as_str())) {
                    return Err(Self::invalid(format!("Subtask {} requires an unknown capability (known: {}).", i + 1, TASK_CAPABILITIES.join(", "))));
                }
                item["required_capabilities"] = json!(req);
            }
            list.push(item);
        }
        let mut body = json!({ "subtasks": list });
        if let Some(a) = agent_id {
            body["agent_id"] = json!(a);
        }
        let data = self.ok_data("POST", &format!("/tasks/{parent_task_id}/subtasks"), Some(body)).await?;
        let created = data.get("subtasks").cloned().unwrap_or(Value::Null);
        Ok(parse_list::<TaskBrief>(created, "subtask list")?.into_iter().filter_map(TaskBrief::clean).collect())
    }

    /// Writes a message as `from_agent_id` (the caller's agent) or as the person. The body is
    /// redacted here; callers strip local paths first.
    pub async fn send_message(&self, from_agent_id: Option<&str>, to_agent_id: Option<&str>, work_task_id: Option<&str>, kind: &str, text: &str) -> Result<TeamMessage, TeamError> {
        for (id, prefix) in [(from_agent_id, "agt_"), (to_agent_id, "agt_"), (work_task_id, "task_")] {
            if let Some(id) = id {
                Self::check(id, prefix)?;
            }
        }
        let text = outgoing(text, MAX_MESSAGE);
        if text.is_empty() {
            return Err(Self::invalid("The message is empty.".into()));
        }
        let kind = if MESSAGE_TYPES.contains(&kind) { kind } else { "note" };
        let mut body = json!({ "message_type": kind, "body": text });
        if let Some(a) = from_agent_id {
            body["from_agent_id"] = json!(a);
        }
        if let Some(a) = to_agent_id {
            body["to_agent_id"] = json!(a);
        }
        if let Some(w) = work_task_id {
            body["work_task_id"] = json!(w);
        }
        let data = self.ok_data("POST", "/messages", Some(body)).await?;
        parse::<TeamMessage>(data, "message")?.clean().ok_or(TeamError::InvalidResponse("message"))
    }

    /// The agent's new messages: direct ones (once), and notes to its work item after `after`.
    pub async fn receive_messages(&self, agent_id: &str, after: Option<&str>) -> Result<Received, TeamError> {
        Self::check(agent_id, "agt_")?;
        let mut body = json!({});
        if let Some(a) = after {
            Self::check(a, "msg_")?;
            body["after"] = json!(a);
        }
        let data = self.ok_data("POST", &format!("/agents/{agent_id}/messages/receive"), Some(body)).await?;
        let raw: RawReceived = parse(data, "messages")?;
        Ok(Received {
            messages: raw.messages.into_iter().take(MAX_ROWS).filter_map(|v| serde_json::from_value::<TeamMessage>(v).ok()).filter_map(TeamMessage::clean).collect(),
            cursor: raw.cursor.filter(|c| valid_id(c, "msg_")),
        })
    }

    /// Uploads what a run changed (slice 7), with a fixed idempotency key so a retry after a
    /// lost answer replays the first one. `Err` only when the server could not be reached (or
    /// answered 5xx / nonsense): the caller retries, then keeps it in the outbox.
    pub async fn upload_changeset(&self, run_id: &str, body: &Value, idempotency_key: &str) -> Result<UploadResult, TeamError> {
        Self::check(run_id, "run_")?;
        if !valid_opaque(idempotency_key) {
            return Err(Self::invalid("Invalid idempotency key.".into()));
        }
        let route = format!("/projects/{}/agent-runs/{run_id}/changeset", self.project_id);
        let headers = vec![("idempotency-key".to_string(), idempotency_key.to_string())];
        let res = self.api.request("POST", &route, Some(body.clone()), headers).await.map_err(|e| TeamError::Unavailable(clean_text(&e, 200, false)))?;
        let details = res.error.as_ref().map(|e| e.details.clone()).unwrap_or(Value::Null);
        let detail = |k: &str| details.get(k).and_then(Value::as_str).map(str::to_string);
        match res.status {
            200 | 201 => {
                let id = res.data.get("changeset_id").and_then(Value::as_str).filter(|i| valid_id(i, "chs_")).ok_or(TeamError::InvalidResponse("changeset"))?;
                let count = |k: &str| res.data.get(k).and_then(Value::as_u64).unwrap_or(0).min(1_000) as u32;
                Ok(UploadResult::Shared { changeset_id: id.to_string(), file_count: count("file_count"), withheld_count: count("withheld_count") })
            }
            409 => Ok(match detail("reason").as_deref() {
                Some("sharing_disabled") => UploadResult::SharingOff,
                Some("changeset_exists") => UploadResult::Exists { changeset_id: detail("changeset_id").filter(|i| valid_id(i, "chs_")) },
                Some("run_not_active") => UploadResult::RunNotActive,
                reason => UploadResult::Refused {
                    reason: clean_text(reason.unwrap_or("conflict"), 40, false),
                    path: None,
                    unclaimed: details.get("paths").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).filter_map(normalize_rel_path).take(50).collect()).unwrap_or_default(),
                    message: res.error.as_ref().map(|e| clean_text(&e.message, 300, false)).unwrap_or_default(),
                },
            }),
            status if status >= 500 || status == 0 => Err(TeamError::Unavailable(format!("server error {status}"))),
            401 => Err(TeamError::Unavailable("not signed in".into())),
            _ => Ok(UploadResult::Refused {
                reason: clean_text(&detail("reason").unwrap_or_else(|| "rejected".into()), 40, false),
                path: detail("path").and_then(|p| normalize_rel_path(&p)),
                unclaimed: Vec::new(),
                message: res.error.as_ref().map(|e| clean_text(&e.message, 300, false)).unwrap_or_default(),
            }),
        }
    }

    /// A teammate's changeset with its files (texts verified against their hashes on arrival).
    /// Past retention the server answers 410: `Rejected { status: 410 }`.
    pub async fn get_changeset(&self, changeset_id: &str) -> Result<IncomingChangeset, TeamError> {
        Self::check(changeset_id, "chs_")?;
        let data = self.ok_data("GET", &format!("/changesets/{changeset_id}"), None).await?;
        let raw: RawChangeset = parse(data, "changeset")?;
        let cs = raw.incoming().ok_or(TeamError::InvalidResponse("changeset"))?;
        if cs.changeset_id != changeset_id {
            return Err(TeamError::InvalidResponse("changeset"));
        }
        Ok(cs)
    }

    /// Catch-up on return: the project's recent changesets (metadata only, newest first), the
    /// same list and caps as the Team view's.
    pub async fn project_changesets(&self) -> Result<Vec<ChangesetMeta>, TeamError> {
        let data = self.ok_data("GET", &format!("/changesets?limit={VIEW_CHANGESETS}"), None).await?;
        Ok(parse_list::<RawChangeset>(data, "changeset list")?.into_iter().take(VIEW_CHANGESETS).filter_map(RawChangeset::meta).collect())
    }

    /// The changesets of a work item (its subtasks' and its own), oldest first, metadata only.
    pub async fn work_item_changesets(&self, work_task_id: &str) -> Result<Vec<ChangesetMeta>, TeamError> {
        Self::check(work_task_id, "task_")?;
        let (by_work, by_task) = (format!("/changesets?work_task_id={work_task_id}&limit=200"), format!("/changesets?task_id={work_task_id}&limit=200"));
        let (subtasks, own) = tokio::join!(self.ok_data("GET", &by_work, None), self.ok_data("GET", &by_task, None));
        let mut list: Vec<ChangesetMeta> = Vec::new();
        for data in [subtasks?, own?] {
            for meta in parse_list::<RawChangeset>(data, "changeset list")?.into_iter().filter_map(RawChangeset::meta) {
                let belongs = meta.work_task_id.as_deref() == Some(work_task_id) || meta.task_id == work_task_id;
                if belongs && !list.iter().any(|m| m.changeset_id == meta.changeset_id) {
                    list.push(meta);
                }
            }
        }
        // Ids are ULIDs: their order is the upload order.
        list.sort_by(|a, b| a.changeset_id.cmp(&b.changeset_id));
        Ok(list)
    }

    /// One task of the project (`GET /tasks/{id}`).
    pub async fn get_task(&self, task_id: &str) -> Result<TaskBrief, TeamError> {
        Self::check(task_id, "task_")?;
        let data = self.ok_data("GET", &format!("/tasks/{task_id}"), None).await?;
        let task = parse::<TaskBrief>(data, "task")?.clean().ok_or(TeamError::InvalidResponse("task"))?;
        if task.task_id != task_id {
            return Err(TeamError::InvalidResponse("task"));
        }
        Ok(task)
    }

    /// The project's live file claims (`GET /claims`: only live agents' unexpired claims).
    pub async fn active_claims(&self) -> Result<Vec<ClaimInfo>, TeamError> {
        let data = self.ok_data("GET", "/claims", None).await?;
        Ok(parse_list::<ClaimInfo>(data, "claim list")?.into_iter().filter_map(ClaimInfo::clean).collect())
    }

    /// Agents, running runs, claims, dependencies and ready tasks of the project: one
    /// `GET /team/view?scope=status` where the server has it, else one request per list.
    pub async fn team_status(&self) -> Result<TeamStatus, TeamError> {
        if let Some(mut data) = self.combined("status").await? {
            return self.status_from(take(&mut data, "agents")?, take(&mut data, "running_runs")?, take(&mut data, "claims")?, take(&mut data, "dependencies")?, take(&mut data, "ready_tasks")?);
        }
        self.team_status_by_list().await
    }

    /// [`Self::team_status`] the way servers without `/team/view` answer it.
    async fn team_status_by_list(&self) -> Result<TeamStatus, TeamError> {
        let (agents, runs, claims, deps, ready) = tokio::join!(
            self.ok_data("GET", "/agents", None),
            self.ok_data("GET", "/agent-runs?status=running&limit=200", None),
            self.ok_data("GET", "/claims", None),
            self.ok_data("GET", "/dependencies", None),
            self.ok_data("GET", "/tasks?status=ready&limit=50", None),
        );
        self.status_from(agents?, runs?, claims?, deps?, ready?)
    }

    /// The combined Team route's `data` for `scope`, or `None` when this server does not have
    /// it (404: an older server, remembered for a while so refreshes do not ask again).
    async fn combined(&self, scope: &str) -> Result<Option<Value>, TeamError> {
        if !self.view_route.worth_asking() {
            return Ok(None);
        }
        match self.ok_data("GET", &format!("/team/view?scope={scope}"), None).await {
            Ok(data @ Value::Object(_)) => {
                self.view_route.found();
                Ok(Some(data))
            }
            Ok(_) => Err(TeamError::InvalidResponse("team view")),
            Err(TeamError::Rejected { status: 404, .. }) => {
                self.view_route.missing();
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }

    /// Validates, caps and cleans the five lists of a team snapshot.
    fn status_from(&self, agents: Value, runs: Value, claims: Value, deps: Value, ready: Value) -> Result<TeamStatus, TeamError> {
        Ok(TeamStatus {
            project_id: self.project_id.clone(),
            agents: parse_list::<TeamAgent>(agents, "agent list")?.into_iter().filter_map(|a| a.clean(&self.device_id)).collect(),
            runs: parse_list::<TeamRun>(runs, "run list")?.into_iter().filter_map(TeamRun::clean).collect(),
            claims: parse_list::<ClaimInfo>(claims, "claim list")?.into_iter().filter_map(ClaimInfo::clean).collect(),
            dependencies: parse_list::<RawDependency>(deps, "dependency list")?.into_iter().filter_map(RawDependency::clean).collect(),
            ready_tasks: parse_list::<TaskBrief>(ready, "task list")?.into_iter().filter_map(TaskBrief::clean).collect(),
            handoffs: Vec::new(),
            tasks: Vec::new(),
            messages: Vec::new(),
            changesets: Vec::new(),
        })
    }

    /// [`Self::team_status`] plus what the Team view needs on top: recent handoffs (with their
    /// notes), recent task titles, messages and changesets. Same validation and caps as every
    /// other list, whether it came from `GET /team/view` or from one request per list.
    pub async fn team_view(&self) -> Result<TeamStatus, TeamError> {
        if let Some(mut data) = self.combined("view").await? {
            let mut status = self.status_from(take(&mut data, "agents")?, take(&mut data, "running_runs")?, take(&mut data, "claims")?, take(&mut data, "dependencies")?, take(&mut data, "ready_tasks")?)?;
            // Messages and changesets are extras: a server that leaves them out still shows the team.
            let extra = |data: &mut Value, key: &str| Ok(data.get_mut(key).map(Value::take).unwrap_or_else(|| Value::Array(Vec::new())));
            let (messages, changesets) = (extra(&mut data, "messages"), extra(&mut data, "changesets"));
            self.add_view(&mut status, take(&mut data, "recent_runs")?, take(&mut data, "tasks")?, messages, changesets)?;
            return Ok(status);
        }
        let (runs_route, tasks_route) = (format!("/agent-runs?limit={RECENT_RUNS}"), format!("/tasks?limit={VIEW_TASKS}"));
        let messages_route = format!("/messages?limit={VIEW_MESSAGES}");
        let changesets_route = format!("/changesets?limit={VIEW_CHANGESETS}");
        let (status, recent, tasks, messages, changesets) = tokio::join!(
            self.team_status_by_list(),
            self.ok_data("GET", &runs_route, None),
            self.ok_data("GET", &tasks_route, None),
            self.ok_data("GET", &messages_route, None),
            self.ok_data("GET", &changesets_route, None),
        );
        let mut status = status?;
        self.add_view(&mut status, recent?, tasks?, messages, changesets)?;
        Ok(status)
    }

    /// Adds the Team view's lists to `status`.
    fn add_view(&self, status: &mut TeamStatus, recent: Value, tasks: Value, messages: Result<Value, TeamError>, changesets: Result<Value, TeamError>) -> Result<(), TeamError> {
        status.handoffs = parse_list::<TeamRun>(recent, "run list")?
            .into_iter()
            .take(RECENT_RUNS)
            .filter_map(TeamRun::clean)
            .filter(|r| HANDOFF_STATUSES.contains(&r.status.as_str()))
            .collect();
        status.tasks = parse_list::<TaskBrief>(tasks, "task list")?.into_iter().take(VIEW_TASKS).filter_map(TaskBrief::clean).collect();
        // A server without messages (404) still shows the rest of the team.
        status.messages = match messages {
            Ok(data) => parse_list::<TeamMessage>(data, "message list")?.into_iter().take(VIEW_MESSAGES).filter_map(TeamMessage::clean).collect(),
            Err(TeamError::Rejected { status: 404, .. }) => Vec::new(),
            Err(e) => return Err(e),
        };
        // Changesets are extra: a server without them (404) or a failed list still shows the team.
        status.changesets = match changesets {
            Ok(data) => parse_list::<RawChangeset>(data, "changeset list")?.into_iter().take(VIEW_CHANGESETS).filter_map(RawChangeset::meta).collect(),
            Err(e) => {
                log::debug!("changesets not listed: {}", e.reason());
                Vec::new()
            }
        };
        Ok(())
    }
}

/// Takes the list `key` out of a combined Team response; a missing list is a malformed answer.
fn take(data: &mut Value, key: &'static str) -> Result<Value, TeamError> {
    data.get_mut(key).map(Value::take).ok_or(TeamError::InvalidResponse("team view"))
}

/// What this session knows about the server's combined `GET /team/view` route.
#[derive(Debug, Default)]
pub struct ViewRoute {
    /// When the server last answered 404 for it (`None` = has it, or not asked yet).
    missing_since: parking_lot::Mutex<Option<std::time::Instant>>,
}

/// An older server is asked again after this long (it may have been upgraded meanwhile).
const VIEW_ROUTE_RECHECK: std::time::Duration = std::time::Duration::from_secs(15 * 60);

impl ViewRoute {
    fn worth_asking(&self) -> bool {
        self.missing_since.lock().is_none_or(|t| t.elapsed() >= VIEW_ROUTE_RECHECK)
    }

    fn missing(&self) {
        *self.missing_since.lock() = Some(std::time::Instant::now());
    }

    fn found(&self) {
        *self.missing_since.lock() = None;
    }

    /// Forgets what is known (a new session may talk to another server).
    pub fn reset(&self) {
        self.found();
    }
}
