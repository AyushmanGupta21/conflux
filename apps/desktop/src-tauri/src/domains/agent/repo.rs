//! Agents, tasks, runs and tool-call records (port of `agent/agentRepository.ts`).

use rusqlite::{params, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::db::{now_ms, Db};
use crate::domains::checks::{parse_object, parse_string_list};

pub const ROLES: [&str; 4] = ["general", "qa", "backend", "frontend"];
pub const DEFAULT_CAPABILITIES: [&str; 4] = ["fs:read", "fs:write", "exec:run", "git:read"];
/// Every agent session is a general agent: what it may do is decided by the project policy and
/// approvals, never by a fixed specialty.
pub const SESSION_ROLE: &str = "general";
pub const SESSION_CAPABILITIES: [&str; 5] = ["fs:read", "fs:write", "exec:run", "git:read", "git:write"];
pub const SESSION_NAME_MAX: usize = 60;
/// Run states that only a live runtime task can be in.
pub const LIVE_RUN_STATUSES: [&str; 4] = ["pending", "running", "paused", "waiting_approval"];

/// Mirrors `agentSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Agent {
    pub agent_id: String,
    pub project_id: String,
    pub name: String,
    pub role: String,
    pub status: String,
    pub runtime_type: String,
    pub capabilities: Vec<String>,
    pub permissions: Value,
    pub current_task_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

impl Agent {
    /// `agent.permissions.autoApproveHighRisk` (JS truthiness).
    pub fn auto_approve_high_risk(&self) -> bool {
        match self.permissions.get("autoApproveHighRisk") {
            None | Some(Value::Null) => false,
            Some(Value::Bool(b)) => *b,
            Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
            Some(Value::String(s)) => !s.is_empty(),
            Some(_) => true,
        }
    }
}

/// Mirrors `agentTaskSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTask {
    pub task_id: String,
    pub project_id: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub assigned_agent_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Mirrors `agentRunSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRun {
    pub run_id: String,
    pub agent_id: String,
    pub project_id: String,
    pub task_id: String,
    pub status: String,
    pub model_provider: String,
    pub model_name: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub failure_code: Option<String>,
    pub failure_message: Option<String>,
    /// "When done, take the next ready task" (team runs only), stored with the run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_working: Option<KeepWorking>,
}

/// Keep working: after this run completes, the agent takes the next ready task of the shared
/// project, at most `max_tasks` times in a row. `step` is how many tasks of the chain were
/// taken automatically before this run (0 = the run a person started).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct KeepWorking {
    pub max_tasks: u32,
    pub step: u32,
}

impl KeepWorking {
    /// Default chain length: at most this many tasks taken automatically after the first.
    pub const DEFAULT_MAX_TASKS: u32 = 5;
    /// Upper bound a person can choose.
    pub const MAX_TASKS_LIMIT: u32 = 20;

    /// Whether the chain may take one more task after this run.
    pub fn can_continue(&self) -> bool {
        self.step < self.max_tasks
    }

    pub fn next(&self) -> Self {
        Self { max_tasks: self.max_tasks, step: self.step + 1 }
    }
}

/// Mirrors `agentToolCallSchema` (`result` omitted when absent, `error` always present).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolCall {
    pub tool_call_id: String,
    pub run_id: String,
    pub tool_name: String,
    pub arguments: Value,
    pub status: String,
    pub started_at: i64,
    pub completed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    pub error: Option<String>,
}

fn row_to_agent(r: &Row<'_>) -> rusqlite::Result<Agent> {
    let caps: String = r.get("capabilities_json")?;
    let perms: String = r.get("permissions_json")?;
    Ok(Agent {
        agent_id: r.get("agent_id")?,
        project_id: r.get("project_id")?,
        name: r.get("name")?,
        role: r.get("role")?,
        status: r.get("status")?,
        runtime_type: r.get("runtime_type")?,
        capabilities: parse_string_list(&caps),
        permissions: parse_object(&perms),
        current_task_id: r.get("current_task_id")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

fn row_to_task(r: &Row<'_>) -> rusqlite::Result<AgentTask> {
    Ok(AgentTask {
        task_id: r.get("task_id")?,
        project_id: r.get("project_id")?,
        title: r.get("title")?,
        description: r.get("description")?,
        status: r.get("status")?,
        assigned_agent_id: r.get("assigned_agent_id")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

fn row_to_run(r: &Row<'_>) -> rusqlite::Result<AgentRun> {
    Ok(AgentRun {
        run_id: r.get("run_id")?,
        agent_id: r.get("agent_id")?,
        project_id: r.get("project_id")?,
        task_id: r.get("task_id")?,
        status: r.get("status")?,
        model_provider: r.get("model_provider")?,
        model_name: r.get("model_name")?,
        started_at: r.get("started_at")?,
        ended_at: r.get("ended_at")?,
        failure_code: r.get("failure_code")?,
        failure_message: r.get("failure_message")?,
        keep_working: keep_working_of(&r.get::<_, String>("execution_metadata_json").unwrap_or_default()),
    })
}

fn keep_working_of(metadata: &str) -> Option<KeepWorking> {
    let value: Value = serde_json::from_str(metadata).ok()?;
    serde_json::from_value::<KeepWorking>(value.get("keepWorking")?.clone()).ok().filter(|k| k.max_tasks >= 1 && k.max_tasks <= KeepWorking::MAX_TASKS_LIMIT)
}

fn row_to_tool_call(r: &Row<'_>) -> rusqlite::Result<AgentToolCall> {
    let args: String = r.get("arguments_json")?;
    let result: Option<String> = r.get("result_json")?;
    Ok(AgentToolCall {
        tool_call_id: r.get("tool_call_id")?,
        run_id: r.get("run_id")?,
        tool_name: r.get("tool_name")?,
        arguments: parse_object(&args),
        status: r.get("status")?,
        started_at: r.get("started_at")?,
        completed_at: r.get("completed_at")?,
        result: result.filter(|s| !s.is_empty()).map(|s| serde_json::from_str(&s).unwrap_or(Value::Null)),
        error: r.get("error_message")?,
    })
}

fn insert_agent(db: &Db, project_id: &str, name: &str, role: &str, capabilities: &[String]) -> rusqlite::Result<Agent> {
    let now = now_ms();
    let agent = Agent {
        agent_id: format!("agent-{}", uuid::Uuid::new_v4()),
        project_id: project_id.into(),
        name: name.into(),
        role: role.into(),
        status: "idle".into(),
        runtime_type: "local".into(),
        capabilities: capabilities.to_vec(),
        permissions: json!({ "autoApproveSafeTools": true }),
        current_task_id: None,
        created_at: now,
        updated_at: now,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO agents (agent_id, project_id, name, role, runtime_type, status, owner_user_id, current_task_id, current_intent_id,
               capabilities_json, permissions_json, server_version, created_at, updated_at, last_heartbeat_at)
             VALUES (?1, ?2, ?3, ?4, 'local', 'idle', 'local_user', NULL, NULL, ?5, ?6, 0, ?7, ?7, ?7)",
            params![agent.agent_id, agent.project_id, agent.name, agent.role, serde_json::to_string(&agent.capabilities).unwrap_or_default(), agent.permissions.to_string(), now],
        )
    })?;
    Ok(agent)
}

/// A project always has at least one open agent session to give a task to (like an empty chat
/// in VS Code or Antigravity). Sessions are not specialised: each is a general agent, and the
/// person decides what each one works on.
pub fn ensure_open_session(db: &Db, project_id: &str) -> rusqlite::Result<Vec<Agent>> {
    let open = list_agents_raw(db, project_id)?;
    if !open.is_empty() {
        return Ok(open);
    }
    Ok(vec![create_session(db, project_id)?])
}

/// A new general agent session, named "Agent N" (the next number in the project, closed
/// sessions included); the person can rename it.
pub fn create_session(db: &Db, project_id: &str) -> rusqlite::Result<Agent> {
    let name = next_session_name(db, project_id)?;
    let caps = SESSION_CAPABILITIES.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    insert_agent(db, project_id, &name, SESSION_ROLE, &caps)
}

fn next_session_name(db: &Db, project_id: &str) -> rusqlite::Result<String> {
    let names: Vec<String> = db.with(|c| c.prepare("SELECT name FROM agents WHERE project_id = ?1")?.query_map([project_id], |r| r.get(0))?.collect())?;
    let highest = names.iter().filter_map(|n| default_session_number(n)).max().unwrap_or(0);
    Ok(format!("Agent {}", highest + 1))
}

/// `Some(n)` for a session still carrying its default name "Agent n".
pub fn default_session_number(name: &str) -> Option<u32> {
    let digits = name.strip_prefix("Agent ")?;
    (!digits.is_empty() && digits.len() <= 6 && digits.bytes().all(|b| b.is_ascii_digit())).then(|| digits.parse().ok()).flatten()
}

/// What a session's name may be: 1-60 characters after trimming, no control characters.
pub fn clean_session_name(raw: &str) -> Option<String> {
    let name = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let ok = !name.is_empty() && name.chars().count() <= SESSION_NAME_MAX && !name.chars().any(char::is_control);
    ok.then_some(name)
}

pub fn rename_agent(db: &Db, agent_id: &str, name: &str) -> rusqlite::Result<usize> {
    db.with(|c| c.execute("UPDATE agents SET name = ?1, updated_at = ?2 WHERE agent_id = ?3 AND archived_at IS NULL", params![name, now_ms(), agent_id]))
}

/// Closes a session: it leaves the list, its runs and history stay.
pub fn archive_agent(db: &Db, agent_id: &str) -> rusqlite::Result<usize> {
    let now = now_ms();
    db.with(|c| c.execute("UPDATE agents SET archived_at = ?1, updated_at = ?1 WHERE agent_id = ?2 AND archived_at IS NULL", params![now, agent_id]))
}

pub fn is_archived(db: &Db, agent_id: &str) -> rusqlite::Result<bool> {
    db.with(|c| {
        c.query_row("SELECT archived_at IS NOT NULL FROM agents WHERE agent_id = ?1", [agent_id], |r| r.get::<_, bool>(0))
            .optional()
            .map(|v| v.unwrap_or(false))
    })
}

fn list_agents_raw(db: &Db, project_id: &str) -> rusqlite::Result<Vec<Agent>> {
    db.with(|c| {
        c.prepare("SELECT * FROM agents WHERE project_id = ?1 AND archived_at IS NULL ORDER BY created_at, rowid")?
            .query_map([project_id], row_to_agent)?
            .collect()
    })
}

pub fn list_agents(db: &Db, project_id: &str) -> rusqlite::Result<Vec<Agent>> {
    ensure_open_session(db, project_id)
}

/// The session's earlier tasks and how they ended, newest first, for a follow-up task.
pub struct ChatTurn {
    pub title: String,
    pub status: String,
    pub summary: Option<String>,
    pub failure: Option<String>,
}

pub fn chat_history(db: &Db, agent_id: &str, except_run_id: &str, limit: usize) -> rusqlite::Result<Vec<ChatTurn>> {
    db.with(|c| {
        c.prepare(
            "SELECT t.title, r.status, r.summary, r.failure_message FROM agent_runs r JOIN tasks t ON t.task_id = r.task_id
              WHERE r.agent_id = ?1 AND r.run_id <> ?2 AND r.status IN ('completed', 'failed', 'cancelled')
              ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?3",
        )?
        .query_map(params![agent_id, except_run_id, limit as i64], |r| Ok(ChatTurn { title: r.get(0)?, status: r.get(1)?, summary: r.get(2)?, failure: r.get(3)? }))?
        .collect()
    })
}

pub fn set_run_summary(db: &Db, run_id: &str, summary: &str) -> rusqlite::Result<()> {
    db.with(|c| c.execute("UPDATE agent_runs SET summary = ?1 WHERE run_id = ?2", params![summary, run_id]))?;
    Ok(())
}

pub fn get_agent(db: &Db, agent_id: &str) -> rusqlite::Result<Option<Agent>> {
    db.with(|c| c.query_row("SELECT * FROM agents WHERE agent_id = ?1", [agent_id], row_to_agent).optional())
}

pub fn create_agent(db: &Db, project_id: &str, name: &str, role: &str, capabilities: Option<Vec<String>>) -> rusqlite::Result<Agent> {
    let caps = capabilities.unwrap_or_else(|| DEFAULT_CAPABILITIES.iter().map(|s| s.to_string()).collect());
    insert_agent(db, project_id, name, role, &caps)
}

/// `current_task_id`: `None` leaves it, `Some(None)` clears it.
pub fn update_agent_status(db: &Db, agent_id: &str, status: &str, current_task_id: Option<Option<&str>>) -> rusqlite::Result<()> {
    let now = now_ms();
    db.with(|c| match current_task_id {
        Some(task) => c.execute(
            "UPDATE agents SET status = ?1, current_task_id = ?2, updated_at = ?3, last_heartbeat_at = ?3 WHERE agent_id = ?4",
            params![status, task, now, agent_id],
        ),
        None => c.execute("UPDATE agents SET status = ?1, updated_at = ?2, last_heartbeat_at = ?2 WHERE agent_id = ?3", params![status, now, agent_id]),
    })?;
    Ok(())
}

pub fn create_task(db: &Db, project_id: &str, title: &str, description: &str, assigned_agent_id: Option<&str>) -> rusqlite::Result<AgentTask> {
    let now = now_ms();
    let task = AgentTask {
        task_id: format!("task-{}", uuid::Uuid::new_v4()),
        project_id: project_id.into(),
        title: title.into(),
        description: description.into(),
        status: "in_progress".into(),
        assigned_agent_id: assigned_agent_id.map(String::from),
        created_at: now,
        updated_at: now,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO tasks (task_id, project_id, title, description, status, assigned_agent_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![task.task_id, task.project_id, task.title, task.description, task.status, task.assigned_agent_id, now],
        )
    })?;
    Ok(task)
}

pub fn get_task(db: &Db, task_id: &str) -> rusqlite::Result<Option<AgentTask>> {
    db.with(|c| c.query_row("SELECT * FROM tasks WHERE task_id = ?1", [task_id], row_to_task).optional())
}

pub fn update_task_status(db: &Db, task_id: &str, status: &str) -> rusqlite::Result<()> {
    db.with(|c| c.execute("UPDATE tasks SET status = ?1, updated_at = ?2 WHERE task_id = ?3", params![status, now_ms(), task_id]))?;
    Ok(())
}

pub fn create_run(db: &Db, agent_id: &str, project_id: &str, task_id: &str, model_provider: &str, model_name: &str, keep_working: Option<KeepWorking>) -> rusqlite::Result<AgentRun> {
    let run = AgentRun {
        run_id: format!("run-{}", uuid::Uuid::new_v4()),
        agent_id: agent_id.into(),
        project_id: project_id.into(),
        task_id: task_id.into(),
        status: "running".into(),
        model_provider: model_provider.into(),
        model_name: model_name.into(),
        started_at: now_ms(),
        ended_at: None,
        failure_code: None,
        failure_message: None,
        keep_working,
    };
    let metadata = match keep_working {
        Some(k) => json!({ "keepWorking": k }).to_string(),
        None => "{}".to_string(),
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO agent_runs (run_id, agent_id, project_id, task_id, status, model_provider, model_name, started_at, ended_at,
               execution_metadata_json, failure_code, failure_message)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9, NULL, NULL)",
            params![run.run_id, run.agent_id, run.project_id, run.task_id, run.status, run.model_provider, run.model_name, run.started_at, metadata],
        )
    })?;
    Ok(run)
}

pub fn get_run(db: &Db, run_id: &str) -> rusqlite::Result<Option<AgentRun>> {
    db.with(|c| c.query_row("SELECT * FROM agent_runs WHERE run_id = ?1", [run_id], row_to_run).optional())
}

pub fn runs_for_project(db: &Db, project_id: &str, agent_id: Option<&str>) -> rusqlite::Result<Vec<AgentRun>> {
    db.with(|c| match agent_id.filter(|a| !a.is_empty()) {
        Some(agent) => c
            .prepare("SELECT * FROM agent_runs WHERE project_id = ?1 AND agent_id = ?2 ORDER BY started_at DESC")?
            .query_map(params![project_id, agent], row_to_run)?
            .collect(),
        None => c.prepare("SELECT * FROM agent_runs WHERE project_id = ?1 ORDER BY started_at DESC")?.query_map([project_id], row_to_run)?.collect(),
    })
}

/// Final or intermediate run status; `end` sets `ended_at`, `failure_code` and `failure_message`.
pub fn update_run_status(db: &Db, run_id: &str, status: &str, end: Option<(i64, Option<&str>, Option<&str>)>) -> rusqlite::Result<()> {
    db.with(|c| match end {
        Some((ended_at, code, message)) => c.execute(
            "UPDATE agent_runs SET status = ?1, ended_at = ?2, failure_code = ?3, failure_message = ?4 WHERE run_id = ?5",
            params![status, ended_at, code, message, run_id],
        ),
        None => c.execute("UPDATE agent_runs SET status = ?1 WHERE run_id = ?2", params![status, run_id]),
    })?;
    Ok(())
}

/// The provider and model a run continues on (Auto moved it to another model mid-run), so
/// the run record names what actually served it.
pub fn update_run_model(db: &Db, run_id: &str, model_provider: &str, model_name: &str) -> rusqlite::Result<()> {
    db.with(|c| c.execute("UPDATE agent_runs SET model_provider = ?1, model_name = ?2 WHERE run_id = ?3", params![model_provider, model_name, run_id]))?;
    Ok(())
}

pub fn create_tool_call(db: &Db, tool_call_id: &str, run_id: &str, tool_name: &str, arguments: &Map<String, Value>, status: &str) -> rusqlite::Result<()> {
    db.with(|c| {
        c.execute(
            "INSERT INTO agent_tool_calls (tool_call_id, run_id, tool_name, arguments_json, status, started_at, completed_at, result_json, error_message)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL, NULL)
             ON CONFLICT(tool_call_id) DO NOTHING",
            params![tool_call_id, run_id, tool_name, Value::Object(arguments.clone()).to_string(), status, now_ms()],
        )
    })?;
    Ok(())
}

pub fn update_tool_call(db: &Db, tool_call_id: &str, status: &str, result: Option<&Value>, error: Option<&str>) -> rusqlite::Result<()> {
    let now = now_ms();
    db.with(|c| {
        c.execute("UPDATE agent_tool_calls SET status = ?1, completed_at = ?2 WHERE tool_call_id = ?3", params![status, now, tool_call_id])?;
        if let Some(result) = result {
            c.execute("UPDATE agent_tool_calls SET result_json = ?1 WHERE tool_call_id = ?2", params![result.to_string(), tool_call_id])?;
        }
        if let Some(error) = error {
            c.execute("UPDATE agent_tool_calls SET error_message = ?1 WHERE tool_call_id = ?2", params![error, tool_call_id])?;
        }
        Ok(())
    })
}

pub fn tool_calls_for_run(db: &Db, run_id: &str) -> rusqlite::Result<Vec<AgentToolCall>> {
    db.with(|c| {
        c.prepare("SELECT * FROM agent_tool_calls WHERE run_id = ?1 ORDER BY started_at DESC, rowid DESC")?
            .query_map([run_id], row_to_tool_call)?
            .collect()
    })
}

pub const TERMINATED_CODE: &str = "PROCESS_TERMINATED";
pub const TERMINATED_MESSAGE: &str = "Agent run was terminated when application exited.";

/// Marks one interrupted run failed (`PROCESS_TERMINATED`) and idles its agent.
pub fn mark_terminated(db: &Db, run_id: &str, agent_id: &str) -> rusqlite::Result<()> {
    let now = now_ms();
    db.with(|c| {
        c.execute(
            "UPDATE agent_runs SET status = 'failed', failure_code = ?1, failure_message = ?2, ended_at = ?3 WHERE run_id = ?4",
            params![TERMINATED_CODE, TERMINATED_MESSAGE, now, run_id],
        )?;
        c.execute("UPDATE agents SET status = 'idle', current_task_id = NULL, updated_at = ?1 WHERE agent_id = ?2", params![now, agent_id])
    })?;
    Ok(())
}

/// TASK-VS-005: runs left live by a previous session (exit or crash) are marked failed.
/// The TS only matched `running`; paused and approval-waiting runs are just as orphaned
/// (nothing can resume their in-memory loop), so every live status is recovered.
pub fn recover_orphaned_runs(db: &Db) -> rusqlite::Result<usize> {
    let orphaned: Vec<(String, String)> = db.with(|c| {
        c.prepare("SELECT run_id, agent_id FROM agent_runs WHERE status IN ('pending', 'running', 'paused', 'waiting_approval')")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect()
    })?;
    for (run_id, agent_id) in &orphaned {
        mark_terminated(db, run_id, agent_id)?;
    }
    Ok(orphaned.len())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::seed;

    #[test]
    fn a_project_starts_with_one_general_session() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/w");
        db.with(|c| c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('p2', 'local', 'P2', 0)", [])).unwrap();
        let agents = list_agents(&db, "p2").unwrap();
        assert_eq!(agents.len(), 1, "one session, no fixed specialists");
        assert_eq!(agents[0].name, "Agent 1");
        assert_eq!(agents[0].role, "general");
        assert_eq!(agents[0].capabilities, SESSION_CAPABILITIES);
        assert_eq!(list_agents(&db, "p2").unwrap().len(), 1, "seeded once");
        let json = serde_json::to_value(&agents[0]).unwrap();
        assert_eq!(json["permissions"], json!({ "autoApproveSafeTools": true }));
        assert_eq!(json["currentTaskId"], Value::Null);
        assert_eq!(json["runtimeType"], "local");
    }

    #[test]
    fn sessions_are_numbered_closed_ones_leave_the_list_and_one_is_always_open() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/w");
        db.with(|c| c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('p2', 'local', 'P2', 0)", [])).unwrap();
        let first = list_agents(&db, "p2").unwrap().remove(0);
        let second = create_session(&db, "p2").unwrap();
        assert_eq!(second.name, "Agent 2");
        assert_eq!(rename_agent(&db, &first.agent_id, "Add order discounts").unwrap(), 1);
        // Numbering follows the highest default name, so a renamed session frees nothing.
        assert_eq!(create_session(&db, "p2").unwrap().name, "Agent 3");
        assert_eq!(archive_agent(&db, &second.agent_id).unwrap(), 1);
        assert!(is_archived(&db, &second.agent_id).unwrap());
        assert_eq!(archive_agent(&db, &second.agent_id).unwrap(), 0, "closing twice does nothing");
        assert_eq!(rename_agent(&db, &second.agent_id, "x").unwrap(), 0, "a closed session is not renamed");
        let names: Vec<String> = list_agents(&db, "p2").unwrap().into_iter().map(|a| a.name).collect();
        assert_eq!(names, ["Add order discounts", "Agent 3"]);
        assert!(get_agent(&db, &second.agent_id).unwrap().is_some(), "its history stays");
        for a in list_agents(&db, "p2").unwrap() {
            archive_agent(&db, &a.agent_id).unwrap();
        }
        let fresh = list_agents(&db, "p2").unwrap();
        assert_eq!(fresh.len(), 1, "closing the last session opens a new one");
        assert_eq!(fresh[0].name, "Agent 4", "closed sessions keep their numbers");
    }

    #[test]
    fn session_names() {
        assert_eq!(default_session_number("Agent 7"), Some(7));
        for name in ["Agent", "Agent ", "Agent x", "agent 1", "Agent 1a", "Agent 1234567"] {
            assert_eq!(default_session_number(name), None, "{name}");
        }
        assert_eq!(clean_session_name("  Fix   the\tbuild "), Some("Fix the build".into()));
        assert_eq!(clean_session_name("   "), None);
        assert_eq!(clean_session_name(&"x".repeat(SESSION_NAME_MAX + 1)), None);
        assert_eq!(clean_session_name("a\u{7}b"), None);
    }

    #[test]
    fn the_old_code_and_qa_pair_becomes_two_general_sessions() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/w");
        db.with(|c| {
            c.execute_batch(
                "INSERT INTO agents (agent_id, project_id, name, role, capabilities_json, created_at, updated_at) VALUES
                   ('a-gen', 'p1', 'General Coding Agent', 'general', '[\"fs:read\",\"fs:write\",\"exec:run\",\"git:read\",\"git:write\"]', 1, 1),
                   ('a-qa', 'p1', 'QA Agent', 'qa', '[\"fs:read\",\"exec:run\",\"git:read\"]', 2, 2),
                   ('a-own', 'p1', 'QA Agent', 'backend', '[\"fs:read\"]', 3, 3);",
            )
        })
        .unwrap();
        // The data part of the migration (the columns already exist in a fresh database).
        let sql = include_str!("../../../migrations/0027_agent_sessions.sql");
        let updates = &sql[sql.find("UPDATE agents").unwrap()..];
        db.with(|c| c.execute_batch(updates)).unwrap();
        let general = get_agent(&db, "a-gen").unwrap().unwrap();
        assert_eq!((general.name.as_str(), general.role.as_str()), ("Agent 1", "general"));
        let qa = get_agent(&db, "a-qa").unwrap().unwrap();
        assert_eq!((qa.name.as_str(), qa.role.as_str()), ("Agent 2", "general"));
        assert_eq!(qa.capabilities, SESSION_CAPABILITIES, "no longer read-only");
        let own = get_agent(&db, "a-own").unwrap().unwrap();
        assert_eq!((own.name.as_str(), own.role.as_str()), ("QA Agent", "backend"), "an agent a person made is left alone");
    }

    #[test]
    fn tasks_runs_and_tool_calls() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/w");
        let agent = create_agent(&db, "p1", "Builder", "backend", None).unwrap();
        assert_eq!(agent.capabilities, DEFAULT_CAPABILITIES);
        let task = create_task(&db, "p1", "Add login", "", Some(&agent.agent_id)).unwrap();
        let run = create_run(&db, &agent.agent_id, "p1", &task.task_id, "mock", "mock-v1", None).unwrap();
        assert_eq!(get_run(&db, &run.run_id).unwrap().unwrap(), run);
        assert!(serde_json::to_value(&run).unwrap().get("keepWorking").is_none());
        let args = json!({ "relativePath": "a.ts" }).as_object().cloned().unwrap();
        create_tool_call(&db, "call-1", &run.run_id, "read_file", &args, "running").unwrap();
        let calls = tool_calls_for_run(&db, &run.run_id).unwrap();
        let json = serde_json::to_value(&calls[0]).unwrap();
        assert!(json.get("result").is_none());
        assert_eq!(json["error"], Value::Null);
        update_tool_call(&db, "call-1", "completed", Some(&json!({ "content": "x" })), None).unwrap();
        let call = &tool_calls_for_run(&db, &run.run_id).unwrap()[0];
        assert_eq!((call.status.as_str(), call.result.clone()), ("completed", Some(json!({ "content": "x" }))));
        assert!(call.completed_at.is_some());
        update_run_status(&db, &run.run_id, "failed", Some((5, Some("EXECUTION_ERROR"), Some("boom")))).unwrap();
        let r = get_run(&db, &run.run_id).unwrap().unwrap();
        assert_eq!((r.ended_at, r.failure_code.as_deref()), (Some(5), Some("EXECUTION_ERROR")));
        assert_eq!(runs_for_project(&db, "p1", Some(&agent.agent_id)).unwrap().len(), 1);
        update_agent_status(&db, &agent.agent_id, "working", Some(Some(&task.task_id))).unwrap();
        assert_eq!(get_agent(&db, &agent.agent_id).unwrap().unwrap().current_task_id.as_deref(), Some(task.task_id.as_str()));
        update_agent_status(&db, &agent.agent_id, "waiting_approval", None).unwrap();
        assert_eq!(get_agent(&db, &agent.agent_id).unwrap().unwrap().current_task_id.as_deref(), Some(task.task_id.as_str()));

        // Keep working is stored with the run and read back.
        let chained = create_run(&db, &agent.agent_id, "p1", &task.task_id, "mock", "mock-v1", Some(KeepWorking { max_tasks: 5, step: 2 })).unwrap();
        let read = get_run(&db, &chained.run_id).unwrap().unwrap();
        assert_eq!(read.keep_working, Some(KeepWorking { max_tasks: 5, step: 2 }));
        assert_eq!(serde_json::to_value(&read).unwrap()["keepWorking"], json!({ "maxTasks": 5, "step": 2 }));
        assert!(read.keep_working.unwrap().can_continue());
        assert!(!KeepWorking { max_tasks: 2, step: 2 }.can_continue());
    }

    #[test]
    fn recovers_orphaned_runs() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/w");
        db.with(|c| c.execute("UPDATE agent_runs SET status = 'waiting_approval' WHERE run_id = 'run-2'", [])).unwrap();
        db.with(|c| c.execute("UPDATE agent_runs SET status = 'running' WHERE run_id = 'run-1'", [])).unwrap();
        assert_eq!(recover_orphaned_runs(&db).unwrap(), 2);
        let r = get_run(&db, "run-1").unwrap().unwrap();
        assert_eq!((r.status.as_str(), r.failure_code.as_deref()), ("failed", Some(TERMINATED_CODE)));
        assert_eq!(get_agent(&db, "agent-1").unwrap().unwrap().status, "idle");
        assert_eq!(recover_orphaned_runs(&db).unwrap(), 0);
    }
}
