//! The `agent:event` payload (`agentEventPayload` / `agentEventDataSchema` in
//! `packages/ipc/src/events.ts`).

use serde::Serialize;
use serde_json::Value;

use super::repo::{AgentRun, AgentTask};
pub use crate::domains::team::ChangeFile;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "type")]
pub enum AgentEventData {
    #[serde(rename = "run.started")]
    RunStarted { timestamp: i64 },
    #[serde(rename = "thought.token")]
    ThoughtToken { text: String, timestamp: i64 },
    #[serde(rename = "tool.requested", rename_all = "camelCase")]
    ToolRequested { tool_call_id: String, tool_name: String, input: Value, risk: String, requires_approval: bool, timestamp: i64 },
    #[serde(rename = "tool.executing", rename_all = "camelCase")]
    ToolExecuting { tool_call_id: String, tool_name: String, timestamp: i64 },
    #[serde(rename = "tool.completed", rename_all = "camelCase")]
    ToolCompleted {
        tool_call_id: String,
        tool_name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        timestamp: i64,
    },
    #[serde(rename = "file.changed")]
    FileChanged {
        path: String,
        action: String,
        timestamp: i64,
        /// Where the write changed the file (editor ranges in the new text), for this device's
        /// editor to show the agent at work. Absent when not located (too large, not a write).
        #[serde(skip_serializing_if = "Option::is_none")]
        ranges: Option<Vec<super::edit_spans::ChangedSpan>>,
    },
    #[serde(rename = "verification.started", rename_all = "camelCase")]
    VerificationStarted { task_type: String, timestamp: i64 },
    /// One check of the run's verification ended. `task_type` names it (`typecheck`, `test`);
    /// `ran` is false when the project has no such check (nothing ran, nothing was verified).
    #[serde(rename = "verification.completed", rename_all = "camelCase")]
    VerificationCompleted { status: String, output: String, task_type: String, ran: bool, timestamp: i64 },
    #[serde(rename = "run.completed")]
    RunCompleted { summary: String, timestamp: i64 },
    #[serde(rename = "run.failed")]
    RunFailed { error: String, timestamp: i64 },
    #[serde(rename = "run.paused")]
    RunPaused { timestamp: i64 },
    #[serde(rename = "run.resumed")]
    RunResumed { timestamp: i64 },
    #[serde(rename = "run.stopped")]
    RunStopped { timestamp: i64 },
    #[serde(rename = "run.redirected")]
    RunRedirected { instruction: String, source: String, timestamp: i64 },
    #[serde(rename = "intent.created", rename_all = "camelCase")]
    IntentCreated { intent_id: String, goal: String, timestamp: i64 },
    #[serde(rename = "conflict.detected", rename_all = "camelCase")]
    ConflictDetected { conflict_id: String, conflict_type: String, resource_key: String, summary: String, timestamp: i64 },
    #[serde(rename = "approval.requested", rename_all = "camelCase")]
    ApprovalRequested { approval_id: String, tool_name: String, parameters_hash: String, risk_class: String, expires_at: i64, timestamp: i64 },
    #[serde(rename = "approval.decided", rename_all = "camelCase")]
    ApprovalDecided { approval_id: String, decision: String, timestamp: i64 },
    /// Keep working: this (completed) run's agent took the next ready task of the shared
    /// project; `run` and `task` are the new local run, which starts right after.
    /// `woke_after_ms` (G9): when the agent had been waiting for blocked work and a team change
    /// woke it, how long from that change reaching this device to this run's start (monotonic
    /// clock). Absent when nothing was measured; never estimated.
    #[serde(rename = "run.continued", rename_all = "camelCase")]
    RunContinued {
        run: AgentRun,
        task: AgentTask,
        shared_task_id: String,
        step: u32,
        max_steps: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        woke_after_ms: Option<u64>,
        timestamp: i64,
    },
    /// Keep working ended and the agent is idle: nothing was ready, the chain limit was
    /// reached, the person stopped it, the run failed, or the team could not be asked.
    #[serde(rename = "agent.idle")]
    AgentIdle { reason: String, message: String, timestamp: i64 },
    /// Live agent edits (team runs): the write went into the file's shared document
    /// (`shared`), or could not (`skipped`, with why). Not sent when nobody shares the file.
    #[serde(rename = "file.shared")]
    FileShared { path: String, outcome: String, message: String, timestamp: i64 },
    /// Shared work (slice 6): what the run got from teammates at its start: the work item and
    /// the finished tasks it builds on (who did them, the files their runs changed).
    #[serde(rename = "team.context", rename_all = "camelCase")]
    TeamContext { work_item: Option<String>, upstream: Vec<UpstreamBrief>, timestamp: i64 },
    /// A message between agents: `received` (it goes into the model's next turn as untrusted
    /// teammate content) or `sent` (by this run's agent).
    #[serde(rename = "team.message")]
    TeamMessage { direction: String, from: String, to: String, text: String, timestamp: i64 },
    /// Keep working: nothing is ready, but a task will be once what it waits on is done; the
    /// agent waits for it (the message says for what) instead of going idle.
    /// `waiting_for_task_ids`: the shared tasks it waits on; `target_task_ids`: the shared tasks
    /// it takes once they are ready (G6). Ids from the server, checked.
    #[serde(rename = "agent.waiting", rename_all = "camelCase")]
    AgentWaiting { message: String, waiting_for: Vec<String>, waiting_for_task_ids: Vec<String>, target_task_ids: Vec<String>, timestamp: i64 },
    /// The model provider is waiting before it retries a turn (a free tier's rate limit), or
    /// continues the turn on its fallback model (`retry_in_ms` 0). Provider text, no secrets.
    #[serde(rename = "model.retrying", rename_all = "camelCase")]
    ModelRetrying { message: String, retry_in_ms: u64, timestamp: i64 },
    /// Auto chose the run's model (at its start): the provider and model it runs on, the tier
    /// (`strong` / `fast`), and one sentence why. `offline`: nothing usable, so the offline
    /// mock (said plainly, never silent). No secrets: ids and fixed text only.
    #[serde(rename = "model.selected", rename_all = "camelCase")]
    ModelSelected { provider: String, model: String, tier: String, reason: String, offline: bool, timestamp: i64 },
    /// Slice 7: code between devices. `shared`: what this run uploaded for its teammates (or
    /// why not); `received`: a teammate's changeset applied to this checkout before the run
    /// started (applied, merged, already, conflict, refused, withheld), or code that has not
    /// arrived (`missing`). Paths and outcomes only; teammate names are text.
    #[serde(rename = "team.changes", rename_all = "camelCase")]
    TeamChanges { direction: String, changeset_id: Option<String>, from: String, message: String, files: Vec<ChangeFile>, timestamp: i64 },
}

/// One finished task a run builds on, for the timeline.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct UpstreamBrief {
    pub title: String,
    pub by: String,
    pub files: Vec<String>,
}

impl AgentEventData {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::RunStarted { .. } => "run.started",
            Self::ThoughtToken { .. } => "thought.token",
            Self::ToolRequested { .. } => "tool.requested",
            Self::ToolExecuting { .. } => "tool.executing",
            Self::ToolCompleted { .. } => "tool.completed",
            Self::FileChanged { .. } => "file.changed",
            Self::VerificationStarted { .. } => "verification.started",
            Self::VerificationCompleted { .. } => "verification.completed",
            Self::RunCompleted { .. } => "run.completed",
            Self::RunFailed { .. } => "run.failed",
            Self::RunPaused { .. } => "run.paused",
            Self::RunResumed { .. } => "run.resumed",
            Self::RunStopped { .. } => "run.stopped",
            Self::RunRedirected { .. } => "run.redirected",
            Self::IntentCreated { .. } => "intent.created",
            Self::ConflictDetected { .. } => "conflict.detected",
            Self::ApprovalRequested { .. } => "approval.requested",
            Self::ApprovalDecided { .. } => "approval.decided",
            Self::RunContinued { .. } => "run.continued",
            Self::AgentIdle { .. } => "agent.idle",
            Self::FileShared { .. } => "file.shared",
            Self::TeamContext { .. } => "team.context",
            Self::TeamMessage { .. } => "team.message",
            Self::AgentWaiting { .. } => "agent.waiting",
            Self::ModelRetrying { .. } => "model.retrying",
            Self::ModelSelected { .. } => "model.selected",
            Self::TeamChanges { .. } => "team.changes",
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentEventPayload {
    pub run_id: String,
    pub agent_id: String,
    pub data: AgentEventData,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn payload_shapes_match_the_contract() {
        let p = AgentEventPayload {
            run_id: "run-1".into(),
            agent_id: "agent-1".into(),
            data: AgentEventData::ToolRequested {
                tool_call_id: "call-1".into(),
                tool_name: "read_file".into(),
                input: json!({ "relativePath": "a" }),
                risk: "low".into(),
                requires_approval: false,
                timestamp: 5,
            },
        };
        assert_eq!(
            serde_json::to_value(&p).unwrap(),
            json!({ "runId": "run-1", "agentId": "agent-1", "data": { "type": "tool.requested", "toolCallId": "call-1", "toolName": "read_file", "input": { "relativePath": "a" }, "risk": "low", "requiresApproval": false, "timestamp": 5 } })
        );
        let done = AgentEventData::ToolCompleted { tool_call_id: "c".into(), tool_name: "t".into(), output: None, error: Some("denied".into()), timestamp: 1 };
        assert_eq!(serde_json::to_value(&done).unwrap(), json!({ "type": "tool.completed", "toolCallId": "c", "toolName": "t", "error": "denied", "timestamp": 1 }));
        let a = AgentEventData::ApprovalRequested { approval_id: "a".into(), tool_name: "t".into(), parameters_hash: "h".into(), risk_class: "high".into(), expires_at: 9, timestamp: 1 };
        assert_eq!(serde_json::to_value(&a).unwrap()["expiresAt"], 9);
        let v = AgentEventData::VerificationStarted { task_type: "test".into(), timestamp: 1 };
        assert_eq!(serde_json::to_value(&v).unwrap(), json!({ "type": "verification.started", "taskType": "test", "timestamp": 1 }));
        let v = AgentEventData::VerificationCompleted { status: "passed".into(), output: "ok".into(), task_type: "typecheck".into(), ran: true, timestamp: 2 };
        assert_eq!(serde_json::to_value(&v).unwrap(), json!({ "type": "verification.completed", "status": "passed", "output": "ok", "taskType": "typecheck", "ran": true, "timestamp": 2 }));
        let c = AgentEventData::ConflictDetected { conflict_id: "x".into(), conflict_type: "ownership".into(), resource_key: "a.ts".into(), summary: "s".into(), timestamp: 1 };
        assert_eq!(serde_json::to_value(&c).unwrap()["conflictType"], "ownership");
        assert_eq!(c.kind(), "conflict.detected");
        let r = AgentEventData::ModelRetrying { message: "Groq free tier limit reached; retrying in 12 s.".into(), retry_in_ms: 12_000, timestamp: 1 };
        assert_eq!(serde_json::to_value(&r).unwrap(), json!({ "type": "model.retrying", "message": "Groq free tier limit reached; retrying in 12 s.", "retryInMs": 12000, "timestamp": 1 }));
        assert_eq!(r.kind(), "model.retrying");
        let s = AgentEventData::ModelSelected {
            provider: "groq".into(),
            model: "openai/gpt-oss-120b".into(),
            tier: "strong".into(),
            reason: "Auto chose GPT-OSS 120B on Groq (strong model): the task mentions “refactor”.".into(),
            offline: false,
            timestamp: 1,
        };
        assert_eq!(
            serde_json::to_value(&s).unwrap(),
            json!({ "type": "model.selected", "provider": "groq", "model": "openai/gpt-oss-120b", "tier": "strong", "reason": "Auto chose GPT-OSS 120B on Groq (strong model): the task mentions “refactor”.", "offline": false, "timestamp": 1 })
        );
        assert_eq!(s.kind(), "model.selected");
    }
}
