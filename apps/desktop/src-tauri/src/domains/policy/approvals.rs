//! Approval records and persistent permissions (port of `policy/approvalRepository.ts`).
//!
//! An approval binds a human decision to one exact tool call: the parameters are hashed with
//! SHA-256 over canonical JSON (sorted keys), so the runtime can refuse to execute a call whose
//! parameters changed after approval. Approvals expire after a TTL (5 minutes by default);
//! deciding an expired approval records `expired`, never `approved`.
//!
//! [`ApprovalHub`] lets the agent runtime wait for a decision:
//! `let rx = hub.wait(&approval.approval_id); … let approved = rx.await.unwrap_or(false);`
//! `approval:decide` resolves the waiter after the decision is stored and audited.

use std::collections::HashMap;

use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;

use super::evaluator::glob_regex;
use crate::db::{now_ms, Db};
use crate::domains::checks::parse_object;

pub const STATUSES: [&str; 4] = ["pending", "approved", "rejected", "expired"];
pub const DEFAULT_TTL_MS: i64 = 5 * 60 * 1000;

/// Mirrors `approvalRecordSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalRecord {
    pub approval_id: String,
    pub workspace_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub tool_name: String,
    pub parameters_hash: String,
    pub parameters: Value,
    pub risk_class: String,
    pub decision_state: String,
    pub status: String,
    pub requested_at: i64,
    pub decided_at: Option<i64>,
    pub decided_by: Option<String>,
    pub expires_at: i64,
}

/// Mirrors `persistentPermissionRecordSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistentPermission {
    pub permission_id: String,
    pub workspace_id: String,
    pub agent_id: String,
    pub tool_name: String,
    pub resource_pattern: String,
    pub granted_at: i64,
    pub expires_at: i64,
}

/// Canonical JSON: object keys sorted recursively, no whitespace.
pub fn canonical_json(v: &Value) -> String {
    match v {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical_json).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let entries: Vec<String> =
                keys.into_iter().map(|k| format!("{}:{}", Value::String(k.clone()), canonical_json(&map[k]))).collect();
            format!("{{{}}}", entries.join(","))
        }
        other => other.to_string(),
    }
}

pub fn parameters_hash(parameters: &Value) -> String {
    hex::encode(Sha256::digest(canonical_json(parameters).as_bytes()))
}

fn row_to_approval(r: &Row<'_>) -> rusqlite::Result<ApprovalRecord> {
    Ok(ApprovalRecord {
        approval_id: r.get("approval_id")?,
        workspace_id: r.get("workspace_id")?,
        run_id: r.get("run_id")?,
        agent_id: r.get("agent_id")?,
        tool_name: r.get("tool_name")?,
        parameters_hash: r.get("parameters_hash")?,
        parameters: parse_object(&r.get::<_, String>("parameters_json")?),
        risk_class: r.get("risk_class")?,
        decision_state: r.get("decision_state")?,
        status: r.get("status")?,
        requested_at: r.get("requested_at")?,
        decided_at: r.get("decided_at")?,
        decided_by: r.get("decided_by")?,
        expires_at: r.get("expires_at")?,
    })
}

fn short_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()[..8].to_string()
}

#[derive(Debug, Clone, Default)]
pub struct NewApproval {
    pub approval_id: Option<String>,
    pub workspace_id: String,
    pub run_id: String,
    pub agent_id: String,
    pub tool_name: String,
    pub parameters: Map<String, Value>,
    pub risk_class: String,
    pub decision_state: String,
    /// Defaults to [`DEFAULT_TTL_MS`].
    pub ttl_ms: Option<i64>,
}

/// TASK-APPROVAL-001: records a pending approval for one tool call.
pub fn create_approval(db: &Db, input: NewApproval) -> rusqlite::Result<ApprovalRecord> {
    let now = now_ms();
    let parameters = Value::Object(input.parameters);
    let record = ApprovalRecord {
        approval_id: input.approval_id.unwrap_or_else(|| format!("appr-{now}-{}", short_id())),
        workspace_id: input.workspace_id,
        run_id: input.run_id,
        agent_id: input.agent_id,
        tool_name: input.tool_name,
        parameters_hash: parameters_hash(&parameters),
        parameters,
        risk_class: input.risk_class,
        decision_state: input.decision_state,
        status: "pending".into(),
        requested_at: now,
        decided_at: None,
        decided_by: None,
        expires_at: now + input.ttl_ms.unwrap_or(DEFAULT_TTL_MS),
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO approvals (approval_id, workspace_id, run_id, agent_id, tool_name, parameters_hash, parameters_json,
               risk_class, decision_state, status, requested_at, decided_at, decided_by, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10, NULL, NULL, ?11)",
            params![
                record.approval_id,
                record.workspace_id,
                record.run_id,
                record.agent_id,
                record.tool_name,
                record.parameters_hash,
                record.parameters.to_string(),
                record.risk_class,
                record.decision_state,
                record.requested_at,
                record.expires_at
            ],
        )
    })?;
    Ok(record)
}

pub fn get_approval(db: &Db, approval_id: &str) -> rusqlite::Result<Option<ApprovalRecord>> {
    db.with(|c| c.query_row("SELECT * FROM approvals WHERE approval_id = ?1", [approval_id], row_to_approval).optional())
}

pub fn list_approvals(db: &Db, workspace_id: &str, status: Option<&str>, run_id: Option<&str>) -> rusqlite::Result<Vec<ApprovalRecord>> {
    let mut sql = "SELECT * FROM approvals WHERE workspace_id = ?".to_string();
    let mut args: Vec<rusqlite::types::Value> = vec![workspace_id.to_string().into()];
    if let Some(s) = status.filter(|s| !s.is_empty()) {
        sql.push_str(" AND status = ?");
        args.push(s.to_string().into());
    }
    if let Some(r) = run_id.filter(|s| !s.is_empty()) {
        sql.push_str(" AND run_id = ?");
        args.push(r.to_string().into());
    }
    sql.push_str(" ORDER BY requested_at DESC");
    db.with(|c| {
        let mut stmt = c.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args.iter()), row_to_approval)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
}

#[derive(Debug, Clone, Default)]
pub struct DecideOptions {
    /// Defaults to `human`.
    pub decided_by: Option<String>,
    pub remember_decision: bool,
    /// Lifetime of the remembered permission (default 24 h).
    pub duration_hours: Option<f64>,
}

/// TASK-APPROVAL-003/005: decides a *pending* approval. Past its TTL the outcome is `expired`
/// whatever the decision. Approving with `remember_decision` grants a persistent permission
/// scoped to the call's file (`filePath`/`path`) or `*`. Returns `None` when the approval does
/// not exist or was already decided.
pub fn decide_approval(db: &Db, approval_id: &str, decision: &str, options: &DecideOptions) -> rusqlite::Result<Option<ApprovalRecord>> {
    let Some(existing) = get_approval(db, approval_id)? else { return Ok(None) };
    if existing.status != "pending" {
        return Ok(None);
    }
    let now = now_ms();
    let status = if existing.expires_at < now {
        "expired"
    } else if decision == "approved" {
        "approved"
    } else {
        "rejected"
    };
    let decided_by = options.decided_by.clone().unwrap_or_else(|| "human".into());
    let changed = db.with(|c| {
        c.execute(
            "UPDATE approvals SET status = ?1, decided_at = ?2, decided_by = ?3 WHERE approval_id = ?4 AND status = 'pending'",
            params![status, now, decided_by, approval_id],
        )
    })?;
    if changed == 0 {
        return Ok(None);
    }
    if status == "approved" && options.remember_decision {
        let pattern = ["filePath", "path"]
            .iter()
            .find_map(|k| existing.parameters.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()))
            .unwrap_or("*")
            .to_string();
        create_persistent_permission(db, &existing.workspace_id, &existing.agent_id, &existing.tool_name, &pattern, options.duration_hours.unwrap_or(24.0))?;
    }
    get_approval(db, approval_id)
}

/// TASK-APPROVAL-005: marks pending approvals past their TTL as `expired`.
pub fn cleanup_expired(db: &Db, workspace_id: Option<&str>) -> rusqlite::Result<usize> {
    let now = now_ms();
    db.with(|c| match workspace_id {
        Some(ws) => c.execute(
            "UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at < ?1 AND workspace_id = ?2",
            params![now, ws],
        ),
        None => c.execute("UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at < ?1", params![now]),
    })
}

/// TASK-APPROVAL-007: a time-boxed grant for an agent + tool (+ resource glob).
pub fn create_persistent_permission(
    db: &Db,
    workspace_id: &str,
    agent_id: &str,
    tool_name: &str,
    resource_pattern: &str,
    duration_hours: f64,
) -> rusqlite::Result<PersistentPermission> {
    let now = now_ms();
    let perm = PersistentPermission {
        permission_id: format!("perm-{now}-{}", short_id()),
        workspace_id: workspace_id.into(),
        agent_id: agent_id.into(),
        tool_name: tool_name.into(),
        resource_pattern: resource_pattern.into(),
        granted_at: now,
        expires_at: now + (duration_hours * 3_600_000.0) as i64,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO persistent_permissions (permission_id, workspace_id, agent_id, tool_name, resource_pattern, granted_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![perm.permission_id, perm.workspace_id, perm.agent_id, perm.tool_name, perm.resource_pattern, perm.granted_at, perm.expires_at],
        )
    })?;
    Ok(perm)
}

/// Unexpired permissions of a workspace.
pub fn list_permissions(db: &Db, workspace_id: &str) -> rusqlite::Result<Vec<PersistentPermission>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM persistent_permissions WHERE workspace_id = ?1 AND expires_at > ?2")?;
        let rows = stmt
            .query_map(params![workspace_id, now_ms()], |r| {
                Ok(PersistentPermission {
                    permission_id: r.get("permission_id")?,
                    workspace_id: r.get("workspace_id")?,
                    agent_id: r.get("agent_id")?,
                    tool_name: r.get("tool_name")?,
                    resource_pattern: r.get("resource_pattern")?,
                    granted_at: r.get("granted_at")?,
                    expires_at: r.get("expires_at")?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })
}

pub fn revoke_permission(db: &Db, workspace_id: &str, permission_id: &str) -> rusqlite::Result<bool> {
    Ok(db.with(|c| {
        c.execute("DELETE FROM persistent_permissions WHERE workspace_id = ?1 AND permission_id = ?2", params![workspace_id, permission_id])
    })? > 0)
}

fn wildcard(pattern: &str, text: &str) -> bool {
    pattern == "*" || pattern == "**" || glob_regex(pattern, false).is_some_and(|r| r.is_match(text))
}

pub fn has_persistent_permission(db: &Db, workspace_id: &str, agent_id: &str, tool_name: &str, resource: &str) -> bool {
    let Ok(perms) = list_permissions(db, workspace_id) else { return false };
    let target = resource.replace('\\', "/");
    perms.iter().any(|p| {
        (p.agent_id == "*" || p.agent_id == agent_id)
            && wildcard(&p.tool_name, tool_name)
            && (target.is_empty() || p.resource_pattern == "*" || wildcard(&p.resource_pattern, &target))
    })
}

/// In-memory rendezvous between a run waiting on an approval and `approval:decide`.
#[derive(Default)]
pub struct ApprovalHub {
    waiters: Mutex<HashMap<String, oneshot::Sender<bool>>>,
}

impl ApprovalHub {
    /// Registers interest in `approval_id`; the receiver yields `true` only for `approved`.
    pub fn wait(&self, approval_id: &str) -> oneshot::Receiver<bool> {
        let (tx, rx) = oneshot::channel();
        self.waiters.lock().insert(approval_id.to_string(), tx);
        rx
    }

    /// Delivers a stored decision; returns whether a run was waiting.
    pub fn resolve(&self, approval_id: &str, approved: bool) -> bool {
        match self.waiters.lock().remove(approval_id) {
            Some(tx) => tx.send(approved).is_ok(),
            None => false,
        }
    }

    /// Drops a waiter (run cancelled); its receiver resolves to an error.
    pub fn cancel(&self, approval_id: &str) {
        self.waiters.lock().remove(approval_id);
    }

    /// Rejects every outstanding wait (app exit).
    pub fn reject_all(&self) {
        for (_, tx) in self.waiters.lock().drain() {
            let _ = tx.send(false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::seed;
    use serde_json::json;

    fn new(ttl: Option<i64>, params: Value) -> NewApproval {
        NewApproval {
            workspace_id: "ws1".into(),
            run_id: "run-1".into(),
            agent_id: "agent-1".into(),
            tool_name: "write_file".into(),
            parameters: params.as_object().cloned().unwrap(),
            risk_class: "medium".into(),
            decision_state: "ASK_USER".into(),
            ttl_ms: ttl,
            ..Default::default()
        }
    }

    #[test]
    fn hashes_are_order_independent() {
        let a = json!({ "b": [1, { "y": 2, "x": "s" }], "a": null });
        let b = json!({ "a": null, "b": [1, { "x": "s", "y": 2 }] });
        assert_eq!(canonical_json(&a), r#"{"a":null,"b":[1,{"x":"s","y":2}]}"#);
        assert_eq!(parameters_hash(&a), parameters_hash(&b));
        assert_eq!(parameters_hash(&a).len(), 64);
        assert_ne!(parameters_hash(&json!({ "a": 1 })), parameters_hash(&a));
    }

    #[test]
    fn create_list_decide_and_remember() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let a = create_approval(&db, new(None, json!({ "filePath": "src/a.ts", "content": "x" }))).unwrap();
        assert_eq!(a.status, "pending");
        assert_eq!(get_approval(&db, &a.approval_id).unwrap().unwrap(), a);
        assert_eq!(list_approvals(&db, "ws1", Some("pending"), Some("run-1")).unwrap().len(), 1);
        assert!(list_approvals(&db, "ws1", Some("approved"), None).unwrap().is_empty());

        let opts = DecideOptions { decided_by: Some("test-user".into()), remember_decision: true, duration_hours: Some(2.0) };
        let decided = decide_approval(&db, &a.approval_id, "approved", &opts).unwrap().unwrap();
        assert_eq!((decided.status.as_str(), decided.decided_by.as_deref()), ("approved", Some("test-user")));
        assert!(decided.decided_at.is_some());
        // Already decided: cannot be flipped.
        assert!(decide_approval(&db, &a.approval_id, "rejected", &opts).unwrap().is_none());
        assert!(has_persistent_permission(&db, "ws1", "agent-1", "write_file", "src/a.ts"));
        assert!(!has_persistent_permission(&db, "ws1", "agent-1", "write_file", "src/b.ts"));
        assert!(decide_approval(&db, "missing", "approved", &opts).unwrap().is_none());
    }

    #[test]
    fn expired_approvals_never_approve() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let a = create_approval(&db, new(Some(-1000), json!({}))).unwrap();
        let decided = decide_approval(&db, &a.approval_id, "approved", &DecideOptions::default()).unwrap().unwrap();
        assert_eq!(decided.status, "expired");
        let b = create_approval(&db, new(Some(-1000), json!({}))).unwrap();
        assert_eq!(cleanup_expired(&db, Some("ws1")).unwrap(), 1);
        assert_eq!(get_approval(&db, &b.approval_id).unwrap().unwrap().status, "expired");
    }

    #[test]
    fn scoped_permissions() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let perm = create_persistent_permission(&db, "ws1", "agent-1", "write_file", "src/**", 12.0).unwrap();
        assert!(has_persistent_permission(&db, "ws1", "agent-1", "write_file", "src/components/Button.tsx"));
        assert!(!has_persistent_permission(&db, "ws1", "agent-1", "write_file", "package.json"));
        assert!(!has_persistent_permission(&db, "ws1", "agent-1", "terminal_exec", "src/test.sh"));
        assert!(!has_persistent_permission(&db, "ws1", "agent-2", "write_file", "src/a.ts"));
        assert!(revoke_permission(&db, "ws1", &perm.permission_id).unwrap());
        assert!(!has_persistent_permission(&db, "ws1", "agent-1", "write_file", "src/components/Button.tsx"));
    }

    #[tokio::test]
    async fn hub_delivers_decisions() {
        let hub = ApprovalHub::default();
        let rx = hub.wait("a1");
        assert!(hub.resolve("a1", true));
        assert!(rx.await.unwrap());
        assert!(!hub.resolve("a1", true));
        let rx2 = hub.wait("a2");
        hub.reject_all();
        assert!(!rx2.await.unwrap());
    }
}
