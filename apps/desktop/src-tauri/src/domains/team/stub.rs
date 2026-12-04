//! Test double: a stateful stand-in for the slice 1 coordination API
//! (`apps/api/src/agents/agentRoutes.ts`, same shapes and rules, in memory) plus the auth
//! routes a real `AuthService` signs in with. Served on 127.0.0.1 by `auth::testing::StubServer`;
//! no test touches a real network. Users are told apart by their bearer token.

use std::collections::HashSet;
use std::sync::Arc;

use parking_lot::Mutex;
use serde_json::{json, Value};

use crate::db::now_ms;
use crate::domains::auth::testing::{StubHandler, StubRequest, StubServer};

pub const PROJECT: &str = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
pub const STALE_MS: i64 = 90_000;
const CLAIM_TTL_MS: i64 = 120_000;

/// `code` → (user id, display name, access token).
pub const USERS: [(&str, &str, &str, &str); 2] = [
    ("alice", "usr_01ARZ3NDEKTSV4RRFFQ69G5AAA", "Alice", "stub-access-alice-AAAAAAAAAAAAAAAA"),
    ("bob", "usr_01ARZ3NDEKTSV4RRFFQ69G5BBB", "Bob", "stub-access-bob-BBBBBBBBBBBBBBBBBB"),
];

#[derive(Debug, Clone)]
pub struct SAgent {
    pub id: String,
    pub owner: String,
    pub owner_name: String,
    pub device: String,
    pub client_id: String,
    pub name: String,
    pub role: String,
    pub status: String,
    pub last_hb: i64,
    pub run: Option<String>,
    pub task: Option<String>,
    /// What its device declared (slice 8); `None` = not declared (matches every task).
    pub capabilities: Option<Vec<String>>,
}

#[derive(Debug, Clone)]
pub struct SRun {
    pub id: String,
    pub agent: String,
    pub task: String,
    pub status: String,
    pub note: Option<String>,
    pub summary: Option<String>,
    pub continues: Option<String>,
    /// The checks a completed run reported (the finish body's `checks`).
    pub checks: Option<Value>,
}

#[derive(Debug, Clone, Default)]
pub struct STask {
    pub id: String,
    pub title: String,
    pub status: String,
    pub priority: String,
    pub assignee: Option<String>,
    /// The work item this task is a subtask of (slice 6).
    pub parent: Option<String>,
    pub description: Option<String>,
    /// `agent:<id>` or `human:<id>`.
    pub created_by: String,
    /// What an agent needs to take it (slice 8, `capabilities.ts`).
    pub required: Vec<String>,
}

/// `capabilities.ts` `missingCapabilities`: what `required` asks that `caps` lacks (`None` = any).
fn missing_caps(required: &[String], caps: Option<&Vec<String>>) -> Vec<String> {
    caps.map(|c| required.iter().filter(|r| !c.contains(r)).cloned().collect()).unwrap_or_default()
}

fn string_list(v: Option<&Value>) -> Option<Vec<String>> {
    v.and_then(Value::as_array).map(|a| {
        let mut l: Vec<String> = a.iter().filter_map(Value::as_str).map(str::to_string).collect();
        l.sort();
        l.dedup();
        l
    })
}

/// A message between agents (slice 6, `workRoutes.ts`).
#[derive(Debug, Clone)]
pub struct SMessage {
    pub id: String,
    pub from_agent: Option<String>,
    pub from_user: String,
    pub to_agent: Option<String>,
    pub work: Option<String>,
    pub task: Option<String>,
    pub run: Option<String>,
    pub kind: String,
    pub body: String,
    pub delivered: bool,
}

#[derive(Debug, Clone)]
pub struct SClaim {
    pub id: String,
    pub agent: String,
    pub owner: String,
    pub run: String,
    pub task: String,
    pub key: String,
    pub active: bool,
    pub expires: i64,
}

#[derive(Debug, Clone)]
pub struct SDep {
    pub id: String,
    pub source: String,
    pub target: String,
    pub satisfied: bool,
}

#[derive(Default)]
pub struct State {
    seq: u64,
    pub agents: Vec<SAgent>,
    pub runs: Vec<SRun>,
    pub tasks: Vec<STask>,
    pub claims: Vec<SClaim>,
    pub deps: Vec<SDep>,
    pub messages: Vec<SMessage>,
    /// Agents whose heartbeats stopped reaching the server (device asleep / offline).
    pub silent: HashSet<String>,
    /// Slice 7: uploaded changesets, in upload order.
    pub changesets: Vec<SChangeset>,
    /// The next this many changeset uploads fail with 503 (the server is unreachable).
    pub fail_uploads: u32,
    /// The next this many changeset downloads fail with 503.
    pub fail_downloads: u32,
    /// The next this many run starts are carried out, but their answer is lost (503).
    pub lose_start_answers: u32,
    /// The next this many agent registrations fail with 500 (a passing server error).
    pub fail_registrations: u32,
    /// The project does not share agents' changes (`share_agent_changes = false`).
    pub sharing_off: bool,
    /// An older server without the combined `GET /team/view` route (404).
    pub no_team_view: bool,
    /// Paths the server refuses as containing a credential (`secret_content`), whatever the content.
    pub refuse_paths: HashSet<String>,
    /// Changesets past retention (410).
    pub expired: HashSet<String>,
    /// Idempotency key -> first answer of a changeset upload.
    idempotent: std::collections::HashMap<String, Reply>,
    /// Project snapshots (`snapshotRoutes.ts`): contents by sha256, and published snapshots
    /// (their DTO with `files`), oldest first.
    pub snapshot_blobs: std::collections::BTreeMap<String, String>,
    pub snapshots: Vec<Value>,
}

/// A changeset as the stub stores it (`run_changesets` + files, texts kept as given).
#[derive(Debug, Clone)]
pub struct SChangeset {
    pub id: String,
    pub run: String,
    pub task: String,
    pub agent: String,
    pub kind: String,
    pub files: Vec<Value>,
    pub withheld: Vec<Value>,
}

type Reply = (u16, Value);

fn ok(status: u16, data: Value) -> Reply {
    (status, json!({ "data": data, "request_id": "req_stub" }))
}

fn err(status: u16, code: &str, message: &str, details: Value) -> Reply {
    (status, json!({ "error": { "code": code, "message": message, "details": details }, "request_id": "req_stub" }))
}

fn live(a: &SAgent, now: i64) -> bool {
    now - a.last_hb <= STALE_MS
}

fn relative(p: &str) -> Option<String> {
    let p = p.trim().replace('\\', "/");
    let p = p.trim_start_matches("./").to_string();
    let bad = p.is_empty() || p.starts_with('/') || p.as_bytes().get(1) == Some(&b':') || p.split('/').any(|s| s.is_empty() || s == "..");
    (!bad).then_some(p)
}

impl State {
    fn id(&mut self, prefix: &str) -> String {
        self.seq += 1;
        format!("{prefix}{:026}", self.seq)
    }

    fn agent_dto(&self, a: &SAgent, now: i64) -> Value {
        let is_live = live(a, now);
        json!({
            "agent_id": a.id, "name": a.name, "role": a.role,
            "owner": { "user_id": a.owner, "display_name": a.owner_name },
            "device_id": a.device, "client_agent_id": a.client_id,
            "status": if is_live { a.status.as_str() } else { "offline" }, "online": is_live,
            "current_task_id": a.task, "current_run_id": a.run,
            "last_heartbeat_at": "2026-11-27T00:00:00.000Z", "created_at": "2026-11-27T00:00:00.000Z",
        })
    }

    fn run_dto(r: &SRun) -> Value {
        json!({
            "run_id": r.id, "agent_id": r.agent, "task_id": r.task, "status": r.status, "summary": r.summary,
            "handoff_note": r.note, "failure_message": null, "continues_run_id": r.continues,
            "started_at": "2026-11-27T00:00:00.000Z", "ended_at": if r.status == "running" { Value::Null } else { json!("2026-11-27T00:01:00.000Z") },
        })
    }

    fn task_dto(t: &STask) -> Value {
        json!({
            "task_id": t.id, "project_id": PROJECT, "title": t.title, "status": t.status, "priority": t.priority,
            "assignee": t.assignee.as_ref().map(|a| json!({ "type": "agent", "id": a })), "version": 1,
            "parent_task_id": t.parent, "description": t.description, "required_capabilities": t.required,
        })
    }

    fn person(&self, agent_id: &str) -> Value {
        match self.agents.iter().find(|a| a.id == agent_id) {
            Some(a) => json!({ "agent_id": a.id, "name": a.name, "owner_user_id": a.owner, "owner_name": a.owner_name }),
            None => Value::Null,
        }
    }

    fn work_item_of(&self, task_id: &str) -> Option<String> {
        let t = self.tasks.iter().find(|t| t.id == task_id)?;
        t.parent.clone().or_else(|| self.tasks.iter().any(|c| c.parent.as_deref() == Some(task_id)).then(|| task_id.to_string()))
    }

    /// `workContext` in `work.ts`.
    fn work_json(&self, task_id: &str) -> Value {
        let task = self.tasks.iter().find(|t| t.id == task_id).cloned().unwrap_or_default();
        let work = task.parent.as_ref().and_then(|p| self.tasks.iter().find(|t| &t.id == p));
        let siblings: Vec<Value> = work
            .map(|w| {
                self.tasks
                    .iter()
                    .filter(|t| t.parent.as_deref() == Some(w.id.as_str()) && t.id != task_id)
                    .map(|t| json!({ "task_id": t.id, "title": t.title, "status": t.status, "agent": t.assignee.as_deref().map(|a| self.person(a)) }))
                    .collect()
            })
            .unwrap_or_default();
        let upstream: Vec<Value> = self
            .deps
            .iter()
            .filter(|d| d.source == task_id)
            .filter_map(|d| self.tasks.iter().find(|t| t.id == d.target && t.status == "done"))
            .map(|t| {
                let run = self.runs.iter().rev().find(|r| r.task == t.id && r.status == "completed");
                let mut files: Vec<String> = run.map(|r| self.claims.iter().filter(|c| c.run == r.id).map(|c| c.key.clone()).collect()).unwrap_or_default();
                files.sort();
                files.dedup();
                let changeset = run.filter(|_| !self.sharing_off).and_then(|r| self.changesets.iter().find(|c| c.run == r.id)).map(|c| json!({ "changeset_id": c.id, "file_count": c.files.len(), "withheld_count": c.withheld.len() }));
                json!({
                    "task_id": t.id, "title": t.title, "status": t.status,
                    "completed_by": run.map(|r| self.person(&r.agent)), "run_id": run.map(|r| r.id.clone()),
                    "summary": run.and_then(|r| r.summary.clone()), "files": files, "completed_at": "2026-11-27T00:01:00.000Z",
                    "changeset": changeset,
                })
            })
            .collect();
        json!({
            "work_item": work.map(|w| json!({ "task_id": w.id, "title": w.title, "description": w.description, "status": w.status })),
            "siblings": siblings,
            "upstream": upstream,
            "changesets": if self.sharing_off { vec![] } else { self.work_changesets(task_id) },
        })
    }

    /// `workChangesets` + `handoffChangesets` in `work.ts`: changesets of completed runs on the
    /// subtasks this one builds on (transitively, inside its work item), in upload order (the
    /// device uploads before it completes), then partial ones of this task's handed-off runs.
    fn work_changesets(&self, task_id: &str) -> Vec<Value> {
        let parent = self.tasks.iter().find(|t| t.id == task_id).and_then(|t| t.parent.clone());
        let mut ancestors: Vec<String> = Vec::new();
        if let Some(parent) = &parent {
            let mut frontier = vec![task_id.to_string()];
            while let Some(next) = frontier.pop() {
                for d in self.deps.iter().filter(|d| d.source == next) {
                    let in_work = self.tasks.iter().any(|t| t.id == d.target && t.parent.as_deref() == Some(parent.as_str()));
                    if in_work && !ancestors.contains(&d.target) {
                        ancestors.push(d.target.clone());
                        frontier.push(d.target.clone());
                    }
                }
            }
        }
        let item = |c: &SChangeset| {
            let run = self.runs.iter().find(|r| r.id == c.run);
            json!({ "changeset_id": c.id, "run_id": c.run, "task_id": c.task, "title": self.tasks.iter().find(|t| t.id == c.task).map(|t| t.title.clone()),
                "completed_by": run.map(|r| self.person(&r.agent)), "kind": c.kind, "file_count": c.files.len(), "withheld_count": c.withheld.len(),
                "completed_at": "2026-11-27T00:01:00.000Z" })
        };
        let completed = self.changesets.iter().filter(|c| ancestors.contains(&c.task) && self.runs.iter().any(|r| r.id == c.run && r.status == "completed"));
        let handed = self.changesets.iter().filter(|c| {
            c.task == task_id && c.kind == "partial" && self.runs.iter().any(|r| r.id == c.run && ["handed_off", "abandoned", "failed", "cancelled"].contains(&r.status.as_str()))
        });
        completed.chain(handed).map(item).collect()
    }

    fn changeset_dto(&self, c: &SChangeset, with_files: bool) -> Value {
        let mut v = json!({
            "changeset_id": c.id, "run_id": c.run, "task_id": c.task, "work_task_id": self.work_item_of(&c.task),
            "agent": self.person(&c.agent), "kind": c.kind, "file_count": c.files.len(), "withheld_count": c.withheld.len(),
            "total_bytes": 0, "base_commit": null, "withheld": c.withheld, "created_at": "2026-11-27T00:01:00.000Z",
            "expires_at": null, "expired": self.expired.contains(&c.id),
        });
        if with_files {
            v["files"] = Value::Array(c.files.clone());
        }
        v
    }

    /// `POST /agent-runs/{runId}/changeset` (`changesetRoutes.ts`, the rules a device meets).
    fn upload_changeset(&mut self, user_id: &str, run_id: &str, body: &Value, key: Option<&str>) -> Result<Reply, Reply> {
        if let Some(prev) = key.and_then(|k| self.idempotent.get(k)) {
            return Ok(prev.clone());
        }
        let ri = self.runs.iter().position(|r| r.id == run_id).ok_or_else(|| err(404, "NOT_FOUND", "The resource was not found.", json!({})))?;
        let run = self.runs[ri].clone();
        self.own_agent(user_id, &run.agent)?;
        if self.sharing_off {
            return Err(err(409, "CONFLICT", "Sharing agents' changes between devices is turned off for this project.", json!({ "reason": "sharing_disabled" })));
        }
        if run.status != "running" && run.status != "completed" {
            return Err(err(409, "CONFLICT", "Changes can be shared while the run is going.", json!({ "reason": "run_not_active", "run_status": run.status })));
        }
        if let Some(c) = self.changesets.iter().find(|c| c.run == run_id) {
            return Err(err(409, "CONFLICT", "This run already shared its changes.", json!({ "reason": "changeset_exists", "changeset_id": c.id })));
        }
        let mut files = Vec::new();
        for f in body.get("files").and_then(Value::as_array).cloned().unwrap_or_default() {
            let path = f.get("path").and_then(Value::as_str).unwrap_or_default().to_string();
            if crate::domains::team::changeset::safe_path(&path).is_none() {
                return Err(err(400, "VALIDATION_ERROR", "unsafe path", json!({ "path": path })));
            }
            if self.refuse_paths.contains(&path) {
                return Err(err(400, "VALIDATION_ERROR", "The file contains a credential; withhold it.", json!({ "reason": "secret_content", "path": path, "kind": "test key" })));
            }
            let mut out = json!({ "path": path, "op": f["op"], "base_text": f.get("base_text"), "after_text": f.get("after_text"), "base_sha256": null, "after_sha256": null,
                "exec_sensitive": crate::domains::team::changeset::is_exec_sensitive(&path), "size": 0 });
            for (text, sha) in [("base_text", "base_sha256"), ("after_text", "after_sha256")] {
                if let Some(t) = f.get(text).and_then(Value::as_str) {
                    let digest = crate::domains::team::sha256_hex(t);
                    if f.get(sha).and_then(Value::as_str).is_some_and(|h| h.to_lowercase() != digest) {
                        return Err(err(400, "VALIDATION_ERROR", "The file does not match its sha256.", json!({ "reason": "sha_mismatch", "path": path })));
                    }
                    out[sha] = json!(digest);
                    out["size"] = json!(t.len());
                }
            }
            files.push(out);
        }
        let claimed: HashSet<String> = self.claims.iter().filter(|c| c.run == run_id).map(|c| c.key.to_lowercase()).collect();
        let unclaimed: Vec<String> = files.iter().filter_map(|f| f["path"].as_str()).filter(|p| !claimed.contains(&p.to_lowercase())).map(str::to_string).collect();
        if !unclaimed.is_empty() {
            return Err(err(409, "CONFLICT", "Only files this run claimed can be shared.", json!({ "reason": "unclaimed_path", "paths": unclaimed })));
        }
        let id = self.id("chs_");
        let c = SChangeset {
            id,
            run: run_id.into(),
            task: run.task.clone(),
            agent: run.agent.clone(),
            kind: body.get("kind").and_then(Value::as_str).unwrap_or("complete").into(),
            files,
            withheld: body.get("withheld").and_then(Value::as_array).cloned().unwrap_or_default(),
        };
        self.changesets.push(c.clone());
        let reply = ok(201, self.changeset_dto(&c, false));
        if let Some(k) = key {
            self.idempotent.insert(k.to_string(), reply.clone());
        }
        Ok(reply)
    }

    /// `waitingOn` in `work.ts`.
    fn waiting_json(&self, agent_id: &str) -> Vec<Value> {
        self.tasks
            .iter()
            .filter(|t| t.status == "ready" && t.assignee.as_deref().is_none_or(|a| a == agent_id))
            .filter_map(|t| {
                let blockers: Vec<Value> = self
                    .deps
                    .iter()
                    .filter(|d| d.source == t.id && !d.satisfied)
                    .filter_map(|d| self.tasks.iter().find(|x| x.id == d.target && x.status != "done" && x.status != "cancelled"))
                    .map(|x| json!({ "task_id": x.id, "title": x.title, "status": x.status, "agent": x.assignee.as_deref().map(|a| self.person(a)) }))
                    .collect();
                (!blockers.is_empty()).then(|| json!({ "task_id": t.id, "title": t.title, "waits_on": blockers }))
            })
            .collect()
    }

    fn message_dto(&self, m: &SMessage) -> Value {
        let from = m.from_agent.as_deref().and_then(|a| self.agents.iter().find(|x| x.id == a));
        let user_name = USERS.iter().find(|u| u.1 == m.from_user).map(|u| u.2);
        json!({
            "message_id": m.id,
            "from": { "type": if m.from_agent.is_some() { "agent" } else { "human" }, "agent_id": m.from_agent, "agent_name": from.map(|a| a.name.clone()), "user_id": m.from_user, "user_name": user_name },
            "to_agent": m.to_agent.as_deref().map(|a| self.person(a)),
            "work_task_id": m.work, "task_id": m.task, "run_id": m.run, "message_type": m.kind, "body": m.body,
            "delivered_at": if m.delivered { json!("2026-11-27T00:01:00.000Z") } else { Value::Null }, "created_at": "2026-11-27T00:00:00.000Z",
        })
    }

    fn agent_idx(&self, id: &str) -> Option<usize> {
        self.agents.iter().position(|a| a.id == id)
    }

    fn task_idx(&self, id: &str) -> Option<usize> {
        self.tasks.iter().position(|t| t.id == id)
    }

    fn release_run_claims(&mut self, run_id: &str) -> Vec<String> {
        let mut released = vec![];
        for c in self.claims.iter_mut().filter(|c| c.run == run_id && c.active) {
            c.active = false;
            released.push(c.key.clone());
        }
        released
    }

    fn latest_handoff(&self, task_id: &str) -> Value {
        let prev = self.runs.iter().rev().find(|r| r.task == task_id && ["handed_off", "abandoned", "failed", "cancelled"].contains(&r.status.as_str()));
        match prev {
            None => Value::Null,
            Some(r) => {
                let name = self.agents.iter().find(|a| a.id == r.agent).map(|a| a.name.clone()).unwrap_or_default();
                json!({ "from_run_id": r.id, "from_agent": { "agent_id": r.agent, "name": name }, "status": r.status,
                    "note": r.note.clone().or_else(|| r.summary.clone()), "ended_at": "2026-11-27T00:01:00.000Z" })
            }
        }
    }

    /// `handOff`: the task returns to the queue, unassigned; claims are released.
    fn hand_off(&mut self, run_id: &str, status: &str, note: Option<String>) {
        let Some(ri) = self.runs.iter().position(|r| r.id == run_id) else { return };
        let agent_id = self.runs[ri].agent.clone();
        let agent_name = self.agent_idx(&agent_id).map(|i| self.agents[i].name.clone()).unwrap_or_default();
        let note = note
            .or_else(|| self.runs[ri].note.clone())
            .or_else(|| (status == "abandoned").then(|| format!("{agent_name} went offline before finishing this task.")));
        self.runs[ri].status = status.into();
        self.runs[ri].note = note;
        self.release_run_claims(run_id);
        let task_id = self.runs[ri].task.clone();
        if let Some(ti) = self.task_idx(&task_id) {
            if self.tasks[ti].assignee.as_deref() == Some(agent_id.as_str()) && !["done", "cancelled"].contains(&self.tasks[ti].status.as_str()) {
                self.tasks[ti].assignee = None;
                self.tasks[ti].status = "ready".into();
            }
        }
        if let Some(ai) = self.agent_idx(&agent_id) {
            self.agents[ai].status = if status == "abandoned" { "offline".into() } else { "idle".into() };
            self.agents[ai].run = None;
            self.agents[ai].task = None;
        }
    }

    fn reap_stale(&mut self, now: i64) {
        let stale: Vec<String> = self
            .runs
            .iter()
            .filter(|r| r.status == "running")
            .filter(|r| self.agents.iter().find(|a| a.id == r.agent).is_some_and(|a| !live(a, now)))
            .map(|r| r.id.clone())
            .collect();
        for run in stale {
            self.hand_off(&run, "abandoned", None);
        }
    }

    fn blocked_by(&self, task_id: &str) -> Vec<Value> {
        self.deps
            .iter()
            .filter(|d| d.source == task_id && !d.satisfied)
            .filter_map(|d| self.tasks.iter().find(|t| t.id == d.target && t.status != "done").map(|t| json!({ "dependency_id": d.id, "task_id": t.id, "title": t.title, "status": t.status })))
            .collect()
    }

    /// `startRunOnTask`.
    fn start_on_task(&mut self, agent_id: &str, task_id: &str, now: i64) -> Result<Value, Reply> {
        let ti = self.task_idx(task_id).ok_or_else(|| err(404, "NOT_FOUND", "The task does not exist in this project.", json!({})))?;
        if ["done", "cancelled"].contains(&self.tasks[ti].status.as_str()) {
            return Err(err(409, "CONFLICT", "The task is already done.", json!({})));
        }
        let agent_caps = self.agent_idx(agent_id).and_then(|ai| self.agents[ai].capabilities.clone());
        let missing = missing_caps(&self.tasks[ti].required, agent_caps.as_ref());
        let retried = self.runs.iter().any(|r| r.task == task_id && r.status == "running" && r.agent == agent_id);
        if !missing.is_empty() && !retried {
            let required = self.tasks[ti].required.clone();
            return Err(err(409, "CONFLICT", &format!("This agent cannot do this task: it needs {}.", missing.join(", ")), json!({ "reason": "capability_mismatch", "missing_capabilities": missing, "required_capabilities": required })));
        }
        let other = self.runs.iter().find(|r| r.task == task_id && r.status == "running" && r.agent != agent_id).cloned();
        if let Some(other) = other {
            let holder = self.agents[self.agent_idx(&other.agent).expect("run agent")].clone();
            if live(&holder, now) {
                return Err(err(409, "CONFLICT", "Already taken.", json!({ "reason": "task_taken", "holder": { "agent_id": holder.id, "name": holder.name, "owner_user_id": holder.owner } })));
            }
            self.hand_off(&other.id, "abandoned", None);
        }
        let existing = self.runs.iter().find(|r| r.agent == agent_id && r.status == "running").cloned();
        if let Some(existing) = existing {
            if existing.task == task_id {
                let task = Self::task_dto(&self.tasks[ti]);
                return Ok(json!({ "run": Self::run_dto(&existing), "task": task, "handoff": self.latest_handoff(task_id), "blocked_by": self.blocked_by(task_id), "work": self.work_json(task_id) }));
            }
            return Err(err(409, "CONFLICT", "This agent is already running another task.", json!({ "reason": "agent_busy", "run_id": existing.id })));
        }
        let handoff = self.latest_handoff(task_id);
        let run_id = self.id("run_");
        let run = SRun {
            id: run_id.clone(),
            agent: agent_id.into(),
            task: task_id.into(),
            status: "running".into(),
            note: None,
            summary: None,
            continues: handoff.get("from_run_id").and_then(Value::as_str).map(str::to_string),
            checks: None,
        };
        self.runs.push(run.clone());
        self.tasks[ti].status = "in_progress".into();
        self.tasks[ti].assignee = Some(agent_id.into());
        let ai = self.agent_idx(agent_id).expect("agent");
        self.agents[ai].status = "working".into();
        self.agents[ai].run = Some(run_id);
        self.agents[ai].task = Some(task_id.into());
        self.agents[ai].last_hb = now;
        Ok(json!({ "run": Self::run_dto(&run), "task": Self::task_dto(&self.tasks[ti]), "handoff": handoff, "blocked_by": self.blocked_by(task_id), "work": self.work_json(task_id) }))
    }

    fn own_agent(&self, user: &str, id: &str) -> Result<usize, Reply> {
        let ai = self.agent_idx(id).ok_or_else(|| err(404, "NOT_FOUND", "The resource was not found.", json!({})))?;
        if self.agents[ai].owner != user {
            return Err(err(403, "FORBIDDEN", "This agent belongs to another member.", json!({})));
        }
        Ok(ai)
    }

    fn handle(&mut self, user: (&str, &str), method: &str, route: &str, query: &str, body: &Value, key: Option<&str>) -> Reply {
        let segments: Vec<&str> = route.trim_start_matches('/').split('/').collect();
        self.dispatch(user, method, &segments, query, body, key).unwrap_or_else(|e| e)
    }

    fn dispatch(&mut self, user: (&str, &str), method: &str, segments: &[&str], query: &str, body: &Value, key: Option<&str>) -> Result<Reply, Reply> {
        let now = now_ms();
        let (user_id, user_name) = user;
        let text = |k: &str| body.get(k).and_then(Value::as_str).map(str::to_string);
        match (method, segments) {
            // The combined Team route: each list exactly as its own route returns it.
            ("GET", ["team", "view"]) => {
                if self.no_team_view {
                    return Err(err(404, "NOT_FOUND", "The resource was not found.", json!({})));
                }
                let scope = query.split('&').find_map(|kv| kv.strip_prefix("scope=")).unwrap_or("view");
                if !["status", "view"].contains(&scope) {
                    return Err(err(400, "VALIDATION_ERROR", "The request is invalid.", json!({})));
                }
                let mut lists: Vec<(&str, &[&str], &str)> = vec![
                    ("agents", &["agents"], ""),
                    ("running_runs", &["agent-runs"], "status=running&limit=200"),
                    ("claims", &["claims"], ""),
                    ("dependencies", &["dependencies"], ""),
                    ("ready_tasks", &["tasks"], "status=ready&limit=50"),
                ];
                if scope == "view" {
                    lists.extend([
                        ("recent_runs", &["agent-runs"] as &[&str], "limit=50"),
                        ("tasks", &["tasks"], "limit=200"),
                        ("messages", &["messages"], "limit=100"),
                        ("changesets", &["changesets"], "limit=100"),
                    ]);
                }
                let mut data = serde_json::Map::new();
                for (key, segments, q) in lists {
                    let (_, reply) = self.dispatch(user, "GET", segments, q, &Value::Null, None)?;
                    data.insert(key.to_string(), reply["data"].clone());
                }
                Ok(ok(200, Value::Object(data)))
            }
            ("GET", ["agents"]) => Ok(ok(200, Value::Array(self.agents.iter().map(|a| self.agent_dto(a, now)).collect()))),
            ("POST", ["agents"]) => {
                if self.fail_registrations > 0 {
                    self.fail_registrations -= 1;
                    return Err(err(500, "INTERNAL_ERROR", "Query read timeout", json!({})));
                }
                let (client_id, device) = (text("client_agent_id").unwrap_or_default(), text("device_id").unwrap_or_default());
                let (name, role) = (text("name").unwrap_or_default(), text("role").unwrap_or_default());
                if client_id.is_empty() || device.is_empty() || name.is_empty() || name.chars().count() > 80 || role.is_empty() || role.chars().count() > 40 {
                    return Err(err(400, "VALIDATION_ERROR", "The request is invalid.", json!({})));
                }
                if let Some(ai) = self.agents.iter().position(|a| a.owner == user_id && a.device == device && a.client_id == client_id) {
                    let a = &mut self.agents[ai];
                    a.name = name;
                    a.role = role;
                    a.last_hb = now;
                    if let Some(caps) = string_list(body.get("capabilities")) {
                        a.capabilities = Some(caps);
                    }
                    if a.run.is_none() {
                        a.status = "idle".into();
                    }
                    let a = a.clone();
                    return Ok(ok(200, self.agent_dto(&a, now)));
                }
                let id = self.id("agt_");
                let agent = SAgent {
                    id,
                    owner: user_id.into(),
                    owner_name: user_name.into(),
                    device,
                    client_id,
                    name,
                    role,
                    status: "idle".into(),
                    last_hb: now,
                    run: None,
                    task: None,
                    capabilities: string_list(body.get("capabilities")),
                };
                self.agents.push(agent.clone());
                Ok(ok(201, self.agent_dto(&agent, now)))
            }
            ("POST", ["agents", id, "heartbeat"]) => {
                let ai = self.own_agent(user_id, id)?;
                if self.silent.contains(*id) {
                    return Err(err(503, "SERVER_UNAVAILABLE", "unreachable", json!({})));
                }
                self.agents[ai].last_hb = now;
                if let Some(run) = self.agents[ai].run.clone() {
                    if let Some(note) = text("progress_note") {
                        if let Some(r) = self.runs.iter_mut().find(|r| r.id == run && r.status == "running") {
                            r.note = Some(note).filter(|n| !n.is_empty());
                        }
                    }
                    for c in self.claims.iter_mut().filter(|c| c.run == run && c.active) {
                        c.expires = now + CLAIM_TTL_MS;
                    }
                }
                let a = self.agents[ai].clone();
                Ok(ok(200, self.agent_dto(&a, now)))
            }
            ("POST", ["agents", id, "next-task"]) => {
                self.reap_stale(now);
                let ai = self.own_agent(user_id, id)?;
                let caps = self.agents[ai].capabilities.clone();
                let rank = |p: &str| match p {
                    "urgent" => 4,
                    "high" => 3,
                    "medium" => 2,
                    _ => 1,
                };
                let mut candidates: Vec<&STask> = self
                    .tasks
                    .iter()
                    .filter(|t| t.status == "ready" && t.assignee.as_deref().is_none_or(|a| a == *id))
                    .filter(|t| missing_caps(&t.required, caps.as_ref()).is_empty())
                    .filter(|t| self.blocked_by(&t.id).is_empty())
                    // A work item with open subtasks is not itself work to take.
                    .filter(|t| !self.tasks.iter().any(|c| c.parent.as_deref() == Some(t.id.as_str()) && c.status != "done" && c.status != "cancelled"))
                    .collect();
                candidates.sort_by_key(|t| std::cmp::Reverse(rank(&t.priority)));
                let Some(task) = candidates.first().map(|t| t.id.clone()) else {
                    let waiting = self.waiting_json(id);
                    if let Some(ai) = self.agent_idx(id) {
                        self.agents[ai].last_hb = now;
                    }
                    return Ok(ok(200, json!({ "run": null, "task": null, "handoff": null, "blocked_by": [], "work": null, "waiting_on": waiting })));
                };
                Ok(ok(200, self.start_on_task(id, &task, now)?))
            }
            ("POST", ["agent-runs"]) => {
                // `agentRoutes.ts`: a retried start with the same key gets the same answer.
                if let Some(prev) = key.and_then(|k| self.idempotent.get(k)) {
                    return Ok(prev.clone());
                }
                let agent_id = text("agent_id").unwrap_or_default();
                self.own_agent(user_id, &agent_id)?;
                let task_id = match (text("task_id"), text("title")) {
                    (Some(t), _) => t,
                    (None, Some(title)) => {
                        let id = self.id("task_");
                        self.tasks.push(STask { id: id.clone(), title, status: "ready".into(), priority: "medium".into(), created_by: format!("human:{user_id}"), ..Default::default() });
                        id
                    }
                    _ => return Err(err(400, "VALIDATION_ERROR", "task_id or title is required", json!({}))),
                };
                let reply = ok(201, self.start_on_task(&agent_id, &task_id, now)?);
                if let Some(k) = key {
                    self.idempotent.insert(k.to_string(), reply.clone());
                }
                if self.lose_start_answers > 0 {
                    self.lose_start_answers -= 1;
                    return Err(err(503, "SERVER_UNAVAILABLE", "unreachable", json!({})));
                }
                Ok(reply)
            }
            ("GET", ["agent-runs"]) => {
                let status = query.split('&').find_map(|kv| kv.strip_prefix("status=")).map(str::to_string);
                Ok(ok(200, Value::Array(self.runs.iter().rev().filter(|r| status.as_deref().is_none_or(|s| r.status == s)).map(Self::run_dto).collect())))
            }
            ("POST", ["agent-runs", id, "finish"]) => {
                let ri = self.runs.iter().position(|r| r.id == *id).ok_or_else(|| err(404, "NOT_FOUND", "The resource was not found.", json!({})))?;
                let agent_id = self.runs[ri].agent.clone();
                let ai = self.own_agent(user_id, &agent_id)?;
                if self.runs[ri].status != "running" {
                    return Ok(ok(200, Self::run_dto(&self.runs[ri])));
                }
                let outcome = text("outcome").unwrap_or_default();
                if outcome == "completed" {
                    self.runs[ri].status = "completed".into();
                    self.runs[ri].summary = text("summary");
                    self.runs[ri].checks = body.get("checks").cloned();
                    self.release_run_claims(id);
                    let task_id = self.runs[ri].task.clone();
                    if let Some(ti) = self.task_idx(&task_id) {
                        self.tasks[ti].status = "done".into();
                    }
                    for d in self.deps.iter_mut().filter(|d| d.target == task_id) {
                        d.satisfied = true;
                    }
                    let a = &mut self.agents[ai];
                    a.status = "idle".into();
                    a.run = None;
                    a.task = None;
                    a.last_hb = now;
                } else {
                    let status = match outcome.as_str() {
                        "handoff" => "handed_off",
                        "failed" => "failed",
                        "cancelled" => "cancelled",
                        _ => return Err(err(400, "VALIDATION_ERROR", "The request is invalid.", json!({}))),
                    };
                    self.hand_off(id, status, text("handoff_note").or_else(|| text("summary")));
                }
                Ok(ok(200, Self::run_dto(&self.runs[ri])))
            }
            ("GET", ["claims"]) => {
                let rows: Vec<Value> = self
                    .claims
                    .iter()
                    .filter(|c| c.active && c.expires > now)
                    .filter_map(|c| {
                        let a = self.agents.iter().find(|a| a.id == c.agent).filter(|a| live(a, now))?;
                        let title = self.tasks.iter().find(|t| t.id == c.task).map(|t| t.title.clone());
                        Some(json!({ "claim_id": c.id, "resource_type": "file", "resource_key": c.key,
                            "agent": { "agent_id": a.id, "name": a.name, "owner_user_id": a.owner },
                            "run_id": c.run, "task": { "task_id": c.task, "title": title }, "expires_at": "2026-11-27T00:02:00.000Z" }))
                    })
                    .collect();
                Ok(ok(200, Value::Array(rows)))
            }
            ("POST", ["claims"]) => {
                let (agent_id, run_id) = (text("agent_id").unwrap_or_default(), text("run_id").unwrap_or_default());
                let key = relative(&text("resource_key").unwrap_or_default()).ok_or_else(|| err(400, "VALIDATION_ERROR", "must be project-relative", json!({})))?;
                self.own_agent(user_id, &agent_id)?;
                let run = self.runs.iter().find(|r| r.id == run_id && r.agent == agent_id).cloned();
                let Some(run) = run.filter(|r| r.status == "running") else {
                    return Err(err(409, "CONFLICT", "The run is not active.", json!({ "reason": "run_not_active" })));
                };
                let mut own = None;
                for i in 0..self.claims.len() {
                    let c = self.claims[i].clone();
                    // Case-insensitive, like the API (`lower(resource_key)`, migration 0005).
                    if !c.active || c.key.to_lowercase() != key.to_lowercase() {
                        continue;
                    }
                    if c.run == run.id {
                        own = Some(i);
                        continue;
                    }
                    let holder = self.agents.iter().find(|a| a.id == c.agent).cloned().expect("holder");
                    if c.expires <= now || !live(&holder, now) {
                        self.claims[i].active = false;
                        continue;
                    }
                    let title = self.tasks.iter().find(|t| t.id == c.task).map(|t| t.title.clone());
                    return Err(err(409, "CONFLICT", &format!("{} is editing {key}.", holder.name), json!({ "reason": "claimed", "holder": {
                        "claim_id": c.id, "agent_id": holder.id, "agent_name": holder.name, "owner_user_id": holder.owner,
                        "owner_name": holder.owner_name, "task_id": c.task, "task_title": title, "expires_at": "2026-11-27T00:02:00.000Z" } })));
                }
                if let Some(i) = own {
                    self.claims[i].expires = now + CLAIM_TTL_MS;
                    let c = &self.claims[i];
                    return Ok(ok(200, json!({ "claim_id": c.id, "resource_type": "file", "resource_key": c.key, "run_id": c.run, "expires_at": "2026-11-27T00:02:00.000Z" })));
                }
                let id = self.id("clm_");
                self.claims.push(SClaim { id: id.clone(), agent: agent_id, owner: user_id.into(), run: run.id.clone(), task: run.task, key: key.clone(), active: true, expires: now + CLAIM_TTL_MS });
                Ok(ok(201, json!({ "claim_id": id, "resource_type": "file", "resource_key": key, "run_id": run.id, "expires_at": "2026-11-27T00:02:00.000Z" })))
            }
            ("POST", ["claims", id, "release"]) => {
                let c = self.claims.iter_mut().find(|c| c.id == *id).ok_or_else(|| err(404, "NOT_FOUND", "The resource was not found.", json!({})))?;
                if c.owner != user_id {
                    return Err(err(403, "FORBIDDEN", "This claim belongs to another member's agent.", json!({})));
                }
                c.active = false;
                Ok(ok(200, json!({ "released": true })))
            }
            ("GET", ["dependencies"]) => Ok(ok(
                200,
                Value::Array(
                    self.deps
                        .iter()
                        .map(|d| {
                            let target = self.tasks.iter().find(|t| t.id == d.target).map(|t| t.status.clone());
                            let satisfied = d.satisfied || target.as_deref() == Some("done");
                            json!({ "dependency_id": d.id, "source": { "type": "task", "id": d.source }, "target": { "type": "task", "id": d.target },
                                "dependency_type": "blocks", "status": if satisfied { "satisfied" } else { "pending" }, "target_status": target,
                                "detected_at": "2026-11-27T00:00:00.000Z", "resolved_at": null })
                        })
                        .collect(),
                ),
            )),
            ("GET", ["tasks"]) => {
                let status = query.split('&').find_map(|kv| kv.strip_prefix("status=")).map(str::to_string);
                Ok(ok(200, Value::Array(self.tasks.iter().filter(|t| status.as_deref().is_none_or(|s| t.status == s)).map(Self::task_dto).collect())))
            }
            ("POST", ["tasks"]) => {
                let title = text("title").filter(|t| !t.trim().is_empty() && t.chars().count() <= 300).ok_or_else(|| err(400, "VALIDATION_ERROR", "The request is invalid.", json!({})))?;
                let id = self.id("task_");
                let task = STask {
                    id,
                    title,
                    status: text("status").unwrap_or_else(|| "backlog".into()),
                    priority: "medium".into(),
                    description: text("description"),
                    created_by: format!("human:{user_id}"),
                    ..Default::default()
                };
                self.tasks.push(task.clone());
                Ok(ok(201, Self::task_dto(&task)))
            }
            // `workRoutes.ts`: subtasks of a work item, from a person or from an agent on that task.
            ("POST", ["tasks", parent, "subtasks"]) => {
                let parent = parent.to_string();
                let pi = self.task_idx(&parent).ok_or_else(|| err(404, "NOT_FOUND", "The task does not exist in this project.", json!({})))?;
                if ["done", "cancelled"].contains(&self.tasks[pi].status.as_str()) {
                    return Err(err(409, "CONFLICT", "The work item is closed.", json!({ "reason": "work_closed" })));
                }
                let agent = text("agent_id");
                if let Some(a) = &agent {
                    self.own_agent(user_id, a)?;
                    if !self.runs.iter().any(|r| &r.agent == a && r.status == "running" && r.task == parent) {
                        return Err(err(409, "CONFLICT", "An agent can only plan subtasks of the task it is working on.", json!({ "reason": "not_on_task" })));
                    }
                }
                let items = body.get("subtasks").and_then(Value::as_array).cloned().unwrap_or_default();
                if items.is_empty() || items.len() > 10 {
                    return Err(err(400, "VALIDATION_ERROR", "The request is invalid.", json!({})));
                }
                let mut created: Vec<String> = Vec::new();
                let mut edges: Vec<(String, String)> = Vec::new();
                for (i, item) in items.iter().enumerate() {
                    let title = item.get("title").and_then(Value::as_str).unwrap_or_default().trim().to_string();
                    if title.is_empty() || title.chars().count() > 300 {
                        return Err(err(400, "VALIDATION_ERROR", "The request is invalid.", json!({})));
                    }
                    let id = self.id("task_");
                    for d in item.get("depends_on").and_then(Value::as_array).cloned().unwrap_or_default() {
                        let target = match d {
                            Value::Number(n) if (n.as_u64().unwrap_or(99) as usize) < i => created[n.as_u64().unwrap() as usize].clone(),
                            Value::String(t) if self.task_idx(&t).is_some() && t != parent => t,
                            _ => return Err(err(400, "VALIDATION_ERROR", "Subtasks can only wait on tasks of this project.", json!({ "field": "depends_on" }))),
                        };
                        edges.push((id.clone(), target));
                    }
                    self.tasks.push(STask {
                        id: id.clone(),
                        title,
                        status: "ready".into(),
                        priority: item.get("priority").and_then(Value::as_str).unwrap_or("medium").into(),
                        assignee: item.get("assignee_agent_id").and_then(Value::as_str).map(str::to_string),
                        parent: Some(parent.clone()),
                        description: item.get("description").and_then(Value::as_str).map(str::to_string),
                        created_by: agent.as_ref().map(|a| format!("agent:{a}")).unwrap_or_else(|| format!("human:{user_id}")),
                        required: string_list(item.get("required_capabilities")).unwrap_or_default(),
                    });
                    created.push(id);
                }
                for (source, target) in edges {
                    let id = self.id("dep_");
                    let satisfied = self.tasks.iter().any(|t| t.id == target && t.status == "done");
                    self.deps.push(SDep { id, source, target, satisfied });
                }
                let subtasks: Vec<Value> = created.iter().filter_map(|id| self.tasks.iter().find(|t| &t.id == id)).map(Self::task_dto).collect();
                Ok(ok(201, json!({ "parent": Self::task_dto(&self.tasks[pi]), "subtasks": subtasks, "dependencies": [] })))
            }
            ("POST", ["messages"]) => {
                let from = text("from_agent_id");
                let mut run = None;
                if let Some(a) = &from {
                    self.own_agent(user_id, a)?;
                    run = self.runs.iter().find(|r| &r.agent == a && r.status == "running").cloned();
                    if run.is_none() {
                        return Err(err(409, "CONFLICT", "An agent can only send messages while it is working on a task.", json!({ "reason": "run_not_active" })));
                    }
                }
                let body_text = text("body").map(|b| b.trim().to_string()).filter(|b| !b.is_empty() && b.chars().count() <= 2000);
                let Some(body_text) = body_text else { return Err(err(400, "VALIDATION_ERROR", "The request is invalid.", json!({}))) };
                let to = text("to_agent_id");
                if let Some(t) = &to {
                    if self.agent_idx(t).is_none() || Some(t) == from.as_ref() {
                        return Err(err(400, "VALIDATION_ERROR", "The recipient is not an agent of this project.", json!({})));
                    }
                }
                let work = text("work_task_id").or_else(|| run.as_ref().map(|r| self.work_item_of(&r.task).unwrap_or_else(|| r.task.clone())));
                if to.is_none() && work.is_none() {
                    return Err(err(400, "VALIDATION_ERROR", "Say which agent or which work item the message is for.", json!({})));
                }
                let id = self.id("msg_");
                let m = SMessage {
                    id,
                    from_agent: from,
                    from_user: user_id.into(),
                    to_agent: to,
                    work,
                    task: run.as_ref().map(|r| r.task.clone()),
                    run: run.as_ref().map(|r| r.id.clone()),
                    kind: text("message_type").unwrap_or_else(|| "note".into()),
                    body: body_text,
                    delivered: false,
                };
                self.messages.push(m.clone());
                Ok(ok(201, self.message_dto(&m)))
            }
            ("GET", ["messages"]) => Ok(ok(200, Value::Array(self.messages.iter().rev().map(|m| self.message_dto(m)).collect()))),
            // Project snapshots (`snapshotRoutes.ts`, the rules a device meets).
            ("POST", ["snapshot-blobs", "missing"]) => {
                let missing: Vec<Value> = body["sha256"].as_array().cloned().unwrap_or_default().into_iter().filter(|s| s.as_str().is_some_and(|s| !self.snapshot_blobs.contains_key(s))).collect();
                Ok(ok(200, json!({ "missing": missing })))
            }
            ("POST", ["snapshot-blobs"]) => {
                let mut stored = Vec::new();
                for b in body["blobs"].as_array().cloned().unwrap_or_default() {
                    let text = b["text"].as_str().unwrap_or_default().to_string();
                    if crate::services::redact::has_secrets(&text) {
                        return Err(err(400, "VALIDATION_ERROR", "The file contains a credential; withhold it.", json!({ "reason": "secret_content" })));
                    }
                    let sha = crate::domains::team::sha256_hex(&text);
                    stored.push(json!({ "sha256": sha, "size": text.len() }));
                    self.snapshot_blobs.insert(sha, text);
                }
                Ok(ok(201, json!({ "stored": stored })))
            }
            ("POST", ["snapshots"]) => {
                let mut files = Vec::new();
                for f in body["files"].as_array().cloned().unwrap_or_default() {
                    let path = f["path"].as_str().unwrap_or_default().to_string();
                    let sha = f["sha256"].as_str().unwrap_or_default().to_string();
                    if crate::domains::team::changeset::safe_path(&path).is_none() || crate::domains::context::authorizer::is_sensitive_file(&path) {
                        return Err(err(400, "VALIDATION_ERROR", "The request is invalid.", json!({ "path": path })));
                    }
                    let Some(text) = self.snapshot_blobs.get(&sha) else {
                        return Err(err(409, "CONFLICT", "Upload the files' contents before publishing.", json!({ "reason": "missing_content" })));
                    };
                    files.push(json!({ "path": path, "sha256": sha, "size": text.len(), "exec_sensitive": crate::domains::team::changeset::is_exec_sensitive(&path) }));
                }
                let id = format!("snp_{:026}", { self.seq += 1; self.seq });
                let withheld = body.get("withheld").cloned().unwrap_or(json!([]));
                let dto = json!({
                    "snapshot_id": id,
                    "author": { "user_id": user_id, "name": user_name },
                    "file_count": files.len(),
                    "total_bytes": 0,
                    "withheld_count": withheld.as_array().map(Vec::len).unwrap_or(0),
                    "withheld": withheld,
                    "created_at": "2026-12-04T10:00:00.000Z",
                    "files": files,
                });
                self.snapshots.push(dto.clone());
                Ok(ok(201, dto))
            }
            ("GET", ["snapshots"]) => {
                let mut seen = HashSet::new();
                let latest: Vec<Value> = self
                    .snapshots
                    .iter()
                    .rev()
                    .filter(|s| seen.insert(s["author"]["user_id"].as_str().unwrap_or_default().to_string()))
                    .map(|s| {
                        let mut meta = s.clone();
                        meta.as_object_mut().map(|m| m.remove("files"));
                        meta
                    })
                    .collect();
                Ok(ok(200, Value::Array(latest)))
            }
            ("GET", ["snapshots", id]) => self.snapshots.iter().find(|s| s["snapshot_id"] == *id).cloned().map(|s| ok(200, s)).ok_or_else(|| err(404, "NOT_FOUND", "The resource was not found.", json!({}))),
            ("POST", ["snapshots", id, "contents"]) => {
                let snap = self.snapshots.iter().find(|s| s["snapshot_id"] == *id).cloned().ok_or_else(|| err(404, "NOT_FOUND", "The resource was not found.", json!({})))?;
                let listed: HashSet<String> = snap["files"].as_array().cloned().unwrap_or_default().iter().filter_map(|f| f["sha256"].as_str().map(str::to_string)).collect();
                let mut contents = Vec::new();
                for sha in body["sha256"].as_array().cloned().unwrap_or_default().iter().filter_map(Value::as_str) {
                    if !listed.contains(sha) {
                        return Err(err(400, "VALIDATION_ERROR", "These contents are not part of the snapshot.", json!({ "reason": "not_in_snapshot" })));
                    }
                    contents.push(json!({ "sha256": sha, "text": self.snapshot_blobs[sha] }));
                }
                Ok(ok(200, json!({ "contents": contents, "remaining": [] })))
            }
            ("POST", ["agent-runs", id, "changeset"]) => {
                if self.fail_uploads > 0 {
                    self.fail_uploads -= 1;
                    return Err(err(503, "SERVER_UNAVAILABLE", "unreachable", json!({})));
                }
                self.upload_changeset(user_id, id, body, key)
            }
            ("GET", ["changesets", id]) => {
                if self.fail_downloads > 0 {
                    self.fail_downloads -= 1;
                    return Err(err(503, "SERVER_UNAVAILABLE", "unreachable", json!({})));
                }
                let c = self.changesets.iter().find(|c| c.id == *id).cloned().ok_or_else(|| err(404, "NOT_FOUND", "The resource was not found.", json!({})))?;
                if self.expired.contains(&c.id) {
                    return Err(err(410, "GONE", "These changes are no longer kept.", json!({ "reason": "expired", "changeset": self.changeset_dto(&c, false) })));
                }
                Ok(ok(200, self.changeset_dto(&c, true)))
            }
            ("GET", ["changesets"]) => {
                let param = |k: &str| query.split('&').find_map(|kv| kv.strip_prefix(&format!("{k}="))).map(str::to_string);
                let (task, work) = (param("task_id"), param("work_task_id"));
                let list = self
                    .changesets
                    .iter()
                    .rev()
                    .filter(|c| task.as_ref().is_none_or(|t| &c.task == t))
                    .filter(|c| work.as_ref().is_none_or(|w| self.work_item_of(&c.task).as_ref() == Some(w)))
                    .map(|c| self.changeset_dto(c, false))
                    .collect();
                Ok(ok(200, Value::Array(list)))
            }
            ("GET", ["tasks", id]) => {
                let ti = self.task_idx(id).ok_or_else(|| err(404, "NOT_FOUND", "The task does not exist in this project.", json!({})))?;
                Ok(ok(200, Self::task_dto(&self.tasks[ti])))
            }
            ("POST", ["agents", id, "messages", "receive"]) => {
                let ai = self.own_agent(user_id, id)?;
                let after = text("after");
                let work = self.agents[ai].task.clone().map(|t| self.work_item_of(&t).unwrap_or(t));
                let mut out = Vec::new();
                for m in self.messages.iter_mut() {
                    let direct = m.to_agent.as_deref() == Some(*id) && !m.delivered;
                    let to_work = m.to_agent.is_none()
                        && work.is_some()
                        && m.work == work
                        && m.from_agent.as_deref() != Some(*id)
                        && after.as_deref().is_none_or(|a| m.id.as_str() > a);
                    if direct {
                        m.delivered = true;
                    }
                    if direct || to_work {
                        out.push(m.clone());
                    }
                }
                let cursor = out.iter().map(|m| m.id.clone()).chain(after).max();
                let messages: Vec<Value> = out.iter().map(|m| self.message_dto(m)).collect();
                Ok(ok(200, json!({ "work_task_id": work, "messages": messages, "cursor": cursor })))
            }
            _ => Err(err(404, "NOT_FOUND", "The resource was not found.", json!({}))),
        }
    }
}

/// The running stub: the HTTP server plus its state, which tests inspect and steer.
pub struct Stub {
    pub server: StubServer,
    pub state: Arc<Mutex<State>>,
}

impl Stub {
    pub async fn start() -> Self {
        let state: Arc<Mutex<State>> = Arc::default();
        let s = state.clone();
        let handler: StubHandler = Arc::new(move |req: &StubRequest| {
            let (path, query) = req.path.split_once('?').unwrap_or((req.path.as_str(), ""));
            match (req.method.as_str(), path) {
                ("GET", "/api/v1/auth/config") => {
                    return (
                        200,
                        json!({ "data": { "authorization_endpoint": "https://idp.example/auth", "client_id": "conflux-desktop",
                            "redirect_uri": "conflux://auth/callback", "scopes": "openid profile email" } }),
                    );
                }
                ("POST", "/api/v1/auth/sessions") => {
                    let code = req.body.get("code").and_then(Value::as_str).unwrap_or_default();
                    let Some((_, id, name, token)) = USERS.iter().find(|u| u.0 == code) else {
                        return err(401, "AUTH_REQUIRED", "bad code", json!({}));
                    };
                    return (
                        201,
                        json!({ "data": { "access_token": token, "token_type": "Bearer", "expires_in": 900, "refresh_token": format!("stub-refresh-{code}-RRRRRRRRRRRRRRRR"),
                            "session_id": "ses_01ARZ3NDEKTSV4RRFFQ69G5FAV", "user": { "id": id, "email": format!("{code}@example.com"), "display_name": name, "avatar_url": null },
                            "organizations": [{ "id": "org_1", "name": "Acme", "slug": "acme", "role": "owner" }] } }),
                    );
                }
                _ => {}
            }
            let Some(route) = path.strip_prefix(&format!("/api/v1/projects/{PROJECT}")) else {
                return err(404, "NOT_FOUND", "The resource was not found.", json!({}));
            };
            let bearer = req.headers.get("authorization").and_then(|h| h.strip_prefix("Bearer ")).unwrap_or_default();
            let Some((_, id, name, _)) = USERS.iter().find(|u| u.3 == bearer) else {
                return err(401, "AUTH_REQUIRED", "Sign in to continue.", json!({}));
            };
            let key = req.headers.get("idempotency-key").map(String::as_str);
            s.lock().handle((id, name), &req.method, route, query, &req.body, key)
        });
        Self { server: StubServer::start(handler).await, state }
    }

    pub fn url(&self) -> String {
        self.server.url.clone()
    }

    pub fn add_task(&self, title: &str, priority: &str) -> String {
        let mut s = self.state.lock();
        let id = s.id("task_");
        s.tasks.push(STask { id: id.clone(), title: title.into(), status: "ready".into(), priority: priority.into(), created_by: "human:test".into(), ..Default::default() });
        id
    }

    /// Slice 8: the capabilities an agent needs to take `task_id`.
    pub fn require(&self, task_id: &str, caps: &[&str]) {
        if let Some(t) = self.state.lock().tasks.iter_mut().find(|t| t.id == task_id) {
            t.required = caps.iter().map(|c| c.to_string()).collect();
        }
    }

    /// What a device declared for the agent named `name` (`None` = nothing declared).
    pub fn declared_capabilities(&self, name: &str) -> Option<Vec<String>> {
        self.state.lock().agents.iter().find(|a| a.name == name).and_then(|a| a.capabilities.clone())
    }

    /// A work item: a backlog task (only its subtasks are work to take).
    pub fn add_work(&self, title: &str) -> String {
        let id = self.add_task(title, "medium");
        if let Some(t) = self.state.lock().tasks.iter_mut().find(|t| t.id == id) {
            t.status = "backlog".into();
        }
        id
    }

    /// A subtask of the work item `parent` (optionally kept for one agent).
    pub fn add_subtask(&self, parent: &str, title: &str, priority: &str, assignee: Option<&str>) -> String {
        let mut s = self.state.lock();
        let id = s.id("task_");
        s.tasks.push(STask {
            id: id.clone(),
            title: title.into(),
            status: "ready".into(),
            priority: priority.into(),
            assignee: assignee.map(str::to_string),
            parent: Some(parent.into()),
            created_by: "human:test".into(),
            ..Default::default()
        });
        id
    }

    /// A message stored as if `from_user` (with `from_agent`, on its running task) had sent it.
    pub fn add_message(&self, from_user: &str, from_agent: Option<&str>, to_agent: Option<&str>, work: Option<&str>, body: &str) -> String {
        let mut s = self.state.lock();
        let id = s.id("msg_");
        let run = from_agent.and_then(|a| s.runs.iter().find(|r| r.agent == a && r.status == "running").cloned());
        s.messages.push(SMessage {
            id: id.clone(),
            from_agent: from_agent.map(str::to_string),
            from_user: from_user.into(),
            to_agent: to_agent.map(str::to_string),
            work: work.map(str::to_string),
            task: run.as_ref().map(|r| r.task.clone()),
            run: run.map(|r| r.id),
            kind: "note".into(),
            body: body.into(),
            delivered: false,
        });
        id
    }

    /// Uploads of changesets (`POST .../changeset`), as `(route, body)`.
    pub fn changeset_uploads(&self) -> Vec<(String, Value)> {
        self.project_calls().into_iter().filter(|(m, r, _)| m == "POST" && r.ends_with("/changeset")).map(|(_, r, b)| (r, b)).collect()
    }

    /// Publishes a snapshot as if `user` ("alice" / "bob") had shared these files (`(path, text)`).
    pub fn add_snapshot(&self, user: &str, files: &[(&str, &str)], withheld: Vec<Value>) -> String {
        let (_, id, name, _) = USERS.iter().find(|u| u.0 == user).copied().expect("a stub user");
        let mut s = self.state.lock();
        for (_, text) in files {
            s.snapshot_blobs.insert(crate::domains::team::sha256_hex(text), text.to_string());
        }
        let body = json!({
            "files": files.iter().map(|(p, t)| json!({ "path": p, "sha256": crate::domains::team::sha256_hex(t) })).collect::<Vec<_>>(),
            "withheld": withheld,
        });
        let (status, dto) = s.dispatch((id, name), "POST", &["snapshots"], "", &body, None).unwrap_or_else(|e| e);
        assert_eq!(status, 201, "{dto}");
        dto["data"]["snapshot_id"].as_str().unwrap().to_string()
    }

    /// Stores a changeset as if `agent_id`'s run `run_id` on `task_id` had uploaded it (files as
    /// the device sends them: `{ path, op, base_text?, after_text? }`; hashes are added).
    pub fn add_changeset(&self, task_id: &str, run_id: &str, agent_id: &str, kind: &str, files: Vec<Value>, withheld: Vec<Value>) -> String {
        let mut s = self.state.lock();
        let id = s.id("chs_");
        let files = files
            .into_iter()
            .map(|mut f| {
                for (text, sha) in [("base_text", "base_sha256"), ("after_text", "after_sha256")] {
                    if let Some(t) = f.get(text).and_then(Value::as_str).map(crate::domains::team::sha256_hex) {
                        if f.get(sha).is_none() {
                            f[sha] = json!(t);
                        }
                    }
                }
                let path = f["path"].as_str().unwrap_or_default().to_string();
                if f.get("exec_sensitive").is_none() {
                    f["exec_sensitive"] = json!(crate::domains::team::changeset::is_exec_sensitive(&path));
                }
                f
            })
            .collect();
        s.changesets.push(SChangeset { id: id.clone(), run: run_id.into(), task: task_id.into(), agent: agent_id.into(), kind: kind.into(), files, withheld });
        id
    }

    /// The latest completed run on `task_id`.
    pub fn completed_run_of(&self, task_id: &str) -> Option<String> {
        self.state.lock().runs.iter().rev().find(|r| r.task == task_id && r.status == "completed").map(|r| r.id.clone())
    }

    pub fn task(&self, id: &str) -> Option<STask> {
        self.state.lock().tasks.iter().find(|t| t.id == id).cloned()
    }

    /// The task as done, finished by a completed run of `agent` with `summary` that claimed `files`.
    pub fn complete_by(&self, task_id: &str, agent_id: &str, summary: &str, files: &[&str]) {
        let mut s = self.state.lock();
        let run_id = s.id("run_");
        s.runs.push(SRun { id: run_id.clone(), agent: agent_id.into(), task: task_id.into(), status: "completed".into(), note: None, summary: Some(summary.into()), continues: None, checks: None });
        for f in files {
            let id = s.id("clm_");
            s.claims.push(SClaim { id, agent: agent_id.into(), owner: String::new(), run: run_id.clone(), task: task_id.into(), key: (*f).into(), active: false, expires: 0 });
        }
        if let Some(t) = s.tasks.iter_mut().find(|t| t.id == task_id) {
            t.status = "done".into();
        }
        for d in s.deps.iter_mut().filter(|d| d.target == task_id) {
            d.satisfied = true;
        }
    }

    /// `source` waits on `target`.
    pub fn add_dependency(&self, source: &str, target: &str) -> String {
        let mut s = self.state.lock();
        let id = s.id("dep_");
        s.deps.push(SDep { id: id.clone(), source: source.into(), target: target.into(), satisfied: false });
        id
    }

    /// The agent's device stops reaching the server: no more heartbeats, last one long ago.
    pub fn go_silent(&self, agent_id: &str) {
        let mut s = self.state.lock();
        s.silent.insert(agent_id.into());
        if let Some(a) = s.agents.iter_mut().find(|a| a.id == agent_id) {
            a.last_hb = now_ms() - 10 * 60_000;
        }
    }

    pub fn agent_by_client(&self, owner: &str, client_id: &str) -> Option<SAgent> {
        self.state.lock().agents.iter().find(|a| a.owner == owner && a.client_id == client_id).cloned()
    }

    pub fn run(&self, run_id: &str) -> Option<SRun> {
        self.state.lock().runs.iter().find(|r| r.id == run_id).cloned()
    }

    pub fn runs_of(&self, agent_id: &str) -> Vec<SRun> {
        self.state.lock().runs.iter().filter(|r| r.agent == agent_id).cloned().collect()
    }

    /// Requests to the coordination API (`/api/v1/projects/...`), as `(method, route?query, body)`.
    pub fn project_calls(&self) -> Vec<(String, String, Value)> {
        let prefix = format!("/api/v1/projects/{PROJECT}");
        self.server
            .requests()
            .into_iter()
            .filter(|r| r.path.starts_with("/api/v1/projects"))
            .map(|r| (r.method.clone(), r.path.strip_prefix(&prefix).unwrap_or(&r.path).to_string(), r.body.clone()))
            .collect()
    }
}
