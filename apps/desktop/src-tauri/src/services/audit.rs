//! Tamper-evident audit log (port of `audit/auditService.ts`).
//!
//! Each workspace has a SHA-256 hash chain: an event's hash covers the previous hash and
//! its own fields, so editing or deleting a past row breaks verification. Metadata is
//! redacted before it is stored.

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::db::{now_ms, Db};
use crate::services::redact::sanitize_json;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Actor {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub name: Option<String>,
}

impl Actor {
    pub fn user(id: &str) -> Self {
        Self { kind: "user".into(), id: id.into(), name: None }
    }
    pub fn agent(id: &str, name: Option<&str>) -> Self {
        Self { kind: "agent".into(), id: id.into(), name: name.map(Into::into) }
    }
    pub fn system() -> Self {
        Self { kind: "system".into(), id: "conflux".into(), name: None }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuditEvent {
    pub event_id: String,
    pub workspace_id: String,
    pub category: String,
    pub action: String,
    pub actor: Actor,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    pub metadata: Value,
    pub hash: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prev_hash: Option<String>,
    pub timestamp: i64,
}

pub struct Record<'a> {
    pub workspace_id: &'a str,
    pub category: &'a str,
    pub action: &'a str,
    pub actor: Actor,
    pub status: &'a str,
    pub resource_id: Option<&'a str>,
    pub resource_type: Option<&'a str>,
    pub metadata: Value,
}

#[allow(clippy::too_many_arguments)]
pub fn compute_hash(
    prev: Option<&str>,
    event_id: &str,
    workspace_id: &str,
    category: &str,
    action: &str,
    actor: &Actor,
    status: &str,
    metadata_json: &str,
    timestamp: i64,
) -> String {
    let payload = [
        prev.unwrap_or("GENESIS"),
        event_id,
        workspace_id,
        category,
        action,
        &format!("{}:{}", actor.kind, actor.id),
        status,
        metadata_json,
        &timestamp.to_string(),
    ]
    .join("::");
    hex::encode(Sha256::digest(payload.as_bytes()))
}

pub fn record(db: &Db, input: Record<'_>) -> rusqlite::Result<AuditEvent> {
    db.tx(|tx| record_in(tx, input))
}

pub fn record_in(c: &Connection, input: Record<'_>) -> rusqlite::Result<AuditEvent> {
    let event_id = uuid::Uuid::new_v4().to_string();
    let timestamp = now_ms();
    let metadata = sanitize_json(&input.metadata);
    let metadata_json = serde_json::to_string(&metadata).unwrap_or_else(|_| "{}".into());
    let prev: Option<String> = c
        .query_row(
            "SELECT hash FROM audit_events WHERE workspace_id = ?1 ORDER BY timestamp DESC, event_id DESC LIMIT 1",
            [input.workspace_id],
            |r| r.get(0),
        )
        .optional()?;
    let hash = compute_hash(
        prev.as_deref(),
        &event_id,
        input.workspace_id,
        input.category,
        input.action,
        &input.actor,
        input.status,
        &metadata_json,
        timestamp,
    );
    c.execute(
        "INSERT INTO audit_events (event_id, workspace_id, category, action, actor_type, actor_id, actor_name, status,
           resource_id, resource_type, metadata_json, hash, prev_hash, timestamp)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
        params![
            event_id,
            input.workspace_id,
            input.category,
            input.action,
            input.actor.kind,
            input.actor.id,
            input.actor.name,
            input.status,
            input.resource_id,
            input.resource_type,
            metadata_json,
            hash,
            prev,
            timestamp
        ],
    )?;
    Ok(AuditEvent {
        event_id,
        workspace_id: input.workspace_id.into(),
        category: input.category.into(),
        action: input.action.into(),
        actor: input.actor,
        status: input.status.into(),
        resource_id: input.resource_id.map(Into::into),
        resource_type: input.resource_type.map(Into::into),
        metadata,
        hash,
        prev_hash: prev,
        timestamp,
    })
}

/// Best-effort audit: a failure to write the audit row is logged, never surfaced as a crash.
pub fn record_quiet(db: &Db, input: Record<'_>) {
    if let Err(e) = record(db, input) {
        log::error!("audit write failed: {e}");
    }
}

fn row_to_event(r: &Row<'_>) -> rusqlite::Result<AuditEvent> {
    let metadata_json: String = r.get("metadata_json")?;
    Ok(AuditEvent {
        event_id: r.get("event_id")?,
        workspace_id: r.get("workspace_id")?,
        category: r.get("category")?,
        action: r.get("action")?,
        actor: Actor { kind: r.get("actor_type")?, id: r.get("actor_id")?, name: r.get("actor_name")? },
        status: r.get("status")?,
        resource_id: r.get("resource_id")?,
        resource_type: r.get("resource_type")?,
        metadata: serde_json::from_str(&metadata_json).unwrap_or(Value::Object(Default::default())),
        hash: r.get("hash")?,
        prev_hash: r.get("prev_hash")?,
        timestamp: r.get("timestamp")?,
    })
}

#[derive(Debug, Default, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Filter {
    pub workspace_id: String,
    pub category: Option<String>,
    pub action: Option<String>,
    pub actor_type: Option<String>,
    pub status: Option<String>,
    pub from_timestamp: Option<i64>,
    pub to_timestamp: Option<i64>,
    pub query: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
}

pub fn list(db: &Db, f: &Filter) -> rusqlite::Result<(Vec<AuditEvent>, i64)> {
    let mut clauses = vec!["workspace_id = ?".to_string()];
    let mut args: Vec<rusqlite::types::Value> = vec![f.workspace_id.clone().into()];
    for (col, val) in [("category", &f.category), ("action", &f.action), ("actor_type", &f.actor_type), ("status", &f.status)] {
        if let Some(v) = val {
            clauses.push(format!("{col} = ?"));
            args.push(v.clone().into());
        }
    }
    if let Some(from) = f.from_timestamp {
        clauses.push("timestamp >= ?".into());
        args.push(from.into());
    }
    if let Some(to) = f.to_timestamp {
        clauses.push("timestamp <= ?".into());
        args.push(to.into());
    }
    if let Some(q) = f.query.as_ref().filter(|q| !q.is_empty()) {
        clauses.push("(action LIKE ? OR actor_name LIKE ? OR actor_id LIKE ? OR resource_id LIKE ?)".into());
        let pattern = format!("%{q}%");
        for _ in 0..4 {
            args.push(pattern.clone().into());
        }
    }
    let where_sql = clauses.join(" AND ");
    db.with(|c| {
        let total: i64 = c.query_row(&format!("SELECT count(*) FROM audit_events WHERE {where_sql}"), rusqlite::params_from_iter(args.iter()), |r| r.get(0))?;
        let mut page_args = args.clone();
        page_args.push(i64::from(f.limit.unwrap_or(50)).into());
        page_args.push(i64::from(f.offset.unwrap_or(0)).into());
        let mut stmt = c.prepare(&format!(
            "SELECT * FROM audit_events WHERE {where_sql} ORDER BY timestamp DESC, event_id DESC LIMIT ? OFFSET ?"
        ))?;
        let events = stmt.query_map(rusqlite::params_from_iter(page_args.iter()), row_to_event)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok((events, total))
    })
}

pub fn get(db: &Db, event_id: &str) -> rusqlite::Result<Option<AuditEvent>> {
    db.with(|c| c.query_row("SELECT * FROM audit_events WHERE event_id = ?1", [event_id], row_to_event).optional())
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChainResult {
    pub valid: bool,
    pub checked_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub corrupted_event_id: Option<String>,
}

pub fn verify_chain(db: &Db, workspace_id: &str) -> rusqlite::Result<ChainResult> {
    let rows: Vec<(AuditEvent, String)> = db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM audit_events WHERE workspace_id = ?1 ORDER BY timestamp ASC, event_id ASC")?;
        let rows = stmt
            .query_map([workspace_id], |r| Ok((row_to_event(r)?, r.get::<_, String>("metadata_json")?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })?;
    let mut expected_prev: Option<String> = None;
    for (i, (ev, metadata_json)) in rows.iter().enumerate() {
        let recomputed = compute_hash(
            ev.prev_hash.as_deref(),
            &ev.event_id,
            &ev.workspace_id,
            &ev.category,
            &ev.action,
            &ev.actor,
            &ev.status,
            metadata_json,
            ev.timestamp,
        );
        if (i > 0 && ev.prev_hash != expected_prev) || recomputed != ev.hash {
            return Ok(ChainResult { valid: false, checked_count: i, corrupted_event_id: Some(ev.event_id.clone()) });
        }
        expected_prev = Some(ev.hash.clone());
    }
    Ok(ChainResult { valid: true, checked_count: rows.len(), corrupted_event_id: None })
}

pub fn export(db: &Db, f: &Filter, format: &str) -> rusqlite::Result<(String, &'static str, String)> {
    let (events, _) = list(db, &Filter { limit: Some(1000), offset: Some(0), ..f.clone() })?;
    let filename = format!("audit-export-{}-{}.{}", f.workspace_id, now_ms(), format);
    if format == "json" {
        return Ok((serde_json::to_string_pretty(&events).unwrap_or_default(), "application/json", filename));
    }
    let esc = |s: &str| {
        if s.contains(',') || s.contains('"') || s.contains('\n') {
            format!("\"{}\"", s.replace('"', "\"\""))
        } else {
            s.to_string()
        }
    };
    let mut lines = vec!["Event ID,Timestamp,Category,Action,Actor Type,Actor ID,Actor Name,Status,Resource Type,Resource ID,Hash,Prev Hash,Metadata".to_string()];
    for e in events {
        let ts = chrono::DateTime::from_timestamp_millis(e.timestamp).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)).unwrap_or_default();
        lines.push(
            [
                esc(&e.event_id),
                esc(&ts),
                esc(&e.category),
                esc(&e.action),
                esc(&e.actor.kind),
                esc(&e.actor.id),
                esc(e.actor.name.as_deref().unwrap_or("")),
                esc(&e.status),
                esc(e.resource_type.as_deref().unwrap_or("")),
                esc(e.resource_id.as_deref().unwrap_or("")),
                esc(&e.hash),
                esc(e.prev_hash.as_deref().unwrap_or("")),
                esc(&e.metadata.to_string()),
            ]
            .join(","),
        );
    }
    Ok((lines.join("\n"), "text/csv", filename))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seed(db: &Db) -> String {
        let ws = "ws-1".to_string();
        db.with(|c| {
            c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('p', 'local', 'p', 0)", [])?;
            c.execute(
                "INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, created_at, last_opened_at) VALUES ('ws-1','p','C:/x','x',0,0)",
                [],
            )
        })
        .unwrap();
        ws
    }

    fn rec<'a>(ws: &'a str, action: &'a str, metadata: Value) -> Record<'a> {
        Record { workspace_id: ws, category: "git", action, actor: Actor::user("u1"), status: "success", resource_id: None, resource_type: None, metadata }
    }

    #[test]
    fn chain_verifies_and_detects_tampering() {
        let db = Db::memory().unwrap();
        let ws = seed(&db);
        record(&db, rec(&ws, "git.init", serde_json::json!({}))).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let second = record(&db, rec(&ws, "git.clone", serde_json::json!({ "token": "abc", "host": "github.com" }))).unwrap();
        assert_eq!(second.metadata["token"], "[REDACTED]");
        assert!(second.prev_hash.is_some());
        assert_eq!(verify_chain(&db, &ws).unwrap(), ChainResult { valid: true, checked_count: 2, corrupted_event_id: None });

        db.with(|c| c.execute("UPDATE audit_events SET action = 'git.push' WHERE event_id = ?1", [&second.event_id])).unwrap();
        let broken = verify_chain(&db, &ws).unwrap();
        assert!(!broken.valid);
        assert_eq!(broken.corrupted_event_id.as_deref(), Some(second.event_id.as_str()));

        let (events, total) = list(&db, &Filter { workspace_id: ws.clone(), query: Some("git".into()), ..Default::default() }).unwrap();
        assert_eq!((events.len(), total), (2, 2));
        let (csv, mime, _) = export(&db, &Filter { workspace_id: ws, ..Default::default() }, "csv").unwrap();
        assert_eq!(mime, "text/csv");
        assert_eq!(csv.lines().count(), 3);
    }
}
