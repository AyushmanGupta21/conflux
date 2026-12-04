//! Observability accounts, incident ingestion and incident → task import (port of
//! `observability/observabilityService.ts`, TASK-OBS-001..005).
//!
//! Tokens live only in the secret store under `obs_token_<connectionId>`; the database keeps
//! the key reference and nothing token-bearing is ever returned. Incident text is untrusted:
//! it is redacted before it becomes a task or a Project Brain memory.

use std::collections::BTreeMap;

use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;
use serde_json::json;

use super::providers::{matches_query, Credentials, Incident, Provider, TestResult};
use crate::db::{now_ms, Db};
use crate::domains::checks::project_id_for_workspace;
use crate::domains::integrations::Transport;
use crate::services::redact::redact;
use crate::services::secrets::SecretStore;

/// Service errors carry a user-facing message; the handler maps them to `INTERNAL_ERROR`.
pub type Result<T> = std::result::Result<T, String>;

fn db_err(e: rusqlite::Error) -> String {
    log::error!("observability database error: {e}");
    "A local database operation failed.".into()
}

/// First eight characters of a random UUID (`randomUUID().slice(0, n)`).
fn short_id(n: usize) -> String {
    uuid::Uuid::new_v4().to_string()[..n].to_string()
}

fn non_empty(s: Option<String>) -> Option<String> {
    s.filter(|v| !v.is_empty())
}

/// Mirrors `observabilityConnectionSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub connection_id: String,
    pub workspace_id: String,
    pub provider: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub organization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub status: String,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<i64>,
}

struct ConnRow {
    connection: Connection,
    secret_key_ref: String,
}

fn row_to_conn(r: &Row<'_>) -> rusqlite::Result<ConnRow> {
    Ok(ConnRow {
        connection: Connection {
            connection_id: r.get("connection_id")?,
            workspace_id: r.get("workspace_id")?,
            provider: r.get("provider")?,
            name: r.get("name")?,
            instance_url: r.get("instance_url")?,
            organization: r.get("organization")?,
            project: r.get("project")?,
            status: r.get("status")?,
            created_at: r.get("created_at")?,
            last_synced_at: r.get("last_synced_at")?,
        },
        secret_key_ref: r.get("secret_key_ref")?,
    })
}

fn find_connection(db: &Db, workspace_id: Option<&str>, connection_id: &str) -> Result<Option<ConnRow>> {
    db.with(|c| {
        c.query_row(
            "SELECT * FROM observability_connections WHERE connection_id = ?1 AND (?2 IS NULL OR workspace_id = ?2)",
            params![connection_id, workspace_id],
            row_to_conn,
        )
        .optional()
    })
    .map_err(db_err)
}

/// `resolveCredentials`: `None` when the token is no longer in the secret store.
fn resolve(secrets: &SecretStore, row: &ConnRow) -> Option<Credentials> {
    secrets.get(&row.secret_key_ref).map(|token| Credentials {
        token,
        instance_url: row.connection.instance_url.clone(),
        organization: row.connection.organization.clone(),
        project: row.connection.project.clone(),
    })
}

pub struct ConnectParams {
    pub workspace_id: String,
    pub provider: Provider,
    pub name: String,
    pub token: String,
    pub instance_url: Option<String>,
    pub organization: Option<String>,
    pub project: Option<String>,
}

/// Stores the token in the secret store and records the connection (without the token).
pub fn connect_account(db: &Db, secrets: &SecretStore, p: ConnectParams) -> Result<Connection> {
    let now = now_ms();
    let connection_id = format!("obs-conn-{now}-{}", short_id(8));
    let secret_key_ref = format!("obs_token_{connection_id}");
    secrets.set(&secret_key_ref, &p.token).map_err(|e| {
        log::error!("storing the observability token failed: {e}");
        "The token could not be stored securely.".to_string()
    })?;
    let (instance_url, organization, project) = (non_empty(p.instance_url), non_empty(p.organization), non_empty(p.project));
    let inserted = db.with(|c| {
        c.execute(
            "INSERT INTO observability_connections (connection_id, workspace_id, provider, name, instance_url, organization, project,
               secret_key_ref, status, created_at, updated_at, last_synced_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'connected', ?9, ?9, NULL)",
            params![connection_id, p.workspace_id, p.provider.as_str(), p.name, instance_url, organization, project, secret_key_ref, now],
        )
    });
    if let Err(e) = inserted {
        let _ = secrets.delete(&secret_key_ref);
        return Err(db_err(e));
    }
    Ok(Connection {
        connection_id,
        workspace_id: p.workspace_id,
        provider: p.provider.as_str().into(),
        name: p.name,
        instance_url,
        organization,
        project,
        status: "connected".into(),
        created_at: now,
        last_synced_at: None,
    })
}

/// Removes the token, the connection's incidents and the connection.
pub fn disconnect_account(db: &Db, secrets: &SecretStore, workspace_id: &str, connection_id: &str) -> Result<bool> {
    let Some(row) = find_connection(db, Some(workspace_id), connection_id)? else { return Ok(false) };
    secrets.delete(&row.secret_key_ref).map_err(|e| {
        log::error!("deleting the observability token failed: {e}");
        "The stored token could not be removed.".to_string()
    })?;
    db.tx(|tx| {
        tx.execute("DELETE FROM observability_incidents WHERE workspace_id = ?1 AND connection_id = ?2", params![workspace_id, connection_id])?;
        tx.execute("DELETE FROM observability_connections WHERE workspace_id = ?1 AND connection_id = ?2", params![workspace_id, connection_id])
    })
    .map_err(db_err)?;
    Ok(true)
}

pub async fn test_connection(db: &Db, secrets: &SecretStore, t: &dyn Transport, workspace_id: &str, connection_id: &str) -> Result<TestResult> {
    let Some(row) = find_connection(db, Some(workspace_id), connection_id)? else {
        return Ok(TestResult { ok: false, message: Some("Connection not found".into()) });
    };
    let Some(credentials) = resolve(secrets, &row) else {
        return Ok(TestResult { ok: false, message: Some("Credentials not available in secure store".into()) });
    };
    let provider = Provider::get(&row.connection.provider)?;
    Ok(provider.test_connection(t, &credentials).await)
}

pub fn list_connections(db: &Db, workspace_id: &str) -> Result<Vec<Connection>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM observability_connections WHERE workspace_id = ?1 ORDER BY rowid")?;
        let rows = stmt.query_map([workspace_id], |r| row_to_conn(r).map(|row| row.connection))?.collect();
        rows
    })
    .map_err(db_err)
}

fn row_to_incident(r: &Row<'_>) -> rusqlite::Result<Incident> {
    let tags_json: String = r.get("tags_json")?;
    let tags: BTreeMap<String, String> = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&tags_json)
        .map(|m| m.into_iter().filter_map(|(k, v)| v.as_str().map(|s| (k, s.to_string()))).collect())
        .unwrap_or_default();
    Ok(Incident {
        incident_id: r.get("incident_id")?,
        connection_id: r.get("connection_id")?,
        workspace_id: r.get("workspace_id")?,
        provider: r.get("provider")?,
        external_id: r.get("external_id")?,
        title: r.get("title")?,
        summary: r.get("summary")?,
        severity: r.get("severity")?,
        status: r.get("status")?,
        service_name: r.get("service_name")?,
        environment: r.get("environment")?,
        stack_trace: r.get("stack_trace")?,
        event_count: Some(r.get("event_count")?),
        first_seen_at: r.get("first_seen_at")?,
        last_seen_at: r.get("last_seen_at")?,
        external_url: r.get("external_url")?,
        tags: Some(tags),
        imported_task_id: r.get("imported_task_id")?,
    })
}

fn find_incident(db: &Db, workspace_id: &str, incident_id: &str) -> Result<Option<Incident>> {
    db.with(|c| c.query_row("SELECT * FROM observability_incidents WHERE workspace_id = ?1 AND incident_id = ?2", params![workspace_id, incident_id], row_to_incident).optional())
        .map_err(db_err)
}

/// Inserts or refreshes the remote incidents of one connection.
fn upsert_incidents(db: &Db, workspace_id: &str, conn: &Connection, incidents: &[Incident], now: i64) -> rusqlite::Result<()> {
    db.tx(|tx| {
        for inc in incidents {
            let tags_json = serde_json::to_string(inc.tags.as_ref().unwrap_or(&BTreeMap::new())).unwrap_or_else(|_| "{}".into());
            let existing: Option<String> = tx
                .query_row(
                    "SELECT incident_id FROM observability_incidents WHERE workspace_id = ?1 AND connection_id = ?2 AND external_id = ?3",
                    params![workspace_id, conn.connection_id, inc.external_id],
                    |r| r.get(0),
                )
                .optional()?;
            match existing {
                Some(incident_id) => {
                    tx.execute(
                        "UPDATE observability_incidents SET title = ?1, summary = ?2, severity = ?3, status = ?4,
                           service_name = COALESCE(?5, service_name), environment = COALESCE(?6, environment),
                           stack_trace = COALESCE(?7, stack_trace), event_count = COALESCE(?8, event_count), last_seen_at = ?9,
                           external_url = COALESCE(?10, external_url), tags_json = ?11, updated_at = ?12
                         WHERE incident_id = ?13",
                        params![
                            inc.title,
                            inc.summary,
                            inc.severity,
                            inc.status,
                            inc.service_name,
                            inc.environment,
                            inc.stack_trace,
                            inc.event_count,
                            inc.last_seen_at,
                            inc.external_url,
                            tags_json,
                            now,
                            incident_id
                        ],
                    )?;
                }
                None => {
                    tx.execute(
                        "INSERT INTO observability_incidents (incident_id, connection_id, workspace_id, provider, external_id, title, summary,
                           severity, status, service_name, environment, stack_trace, event_count, first_seen_at, last_seen_at, external_url,
                           tags_json, imported_task_id, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, NULL, ?18, ?18)",
                        params![
                            format!("obs-inc-{}-{}", now_ms(), short_id(8)),
                            conn.connection_id,
                            workspace_id,
                            conn.provider,
                            inc.external_id,
                            inc.title,
                            inc.summary,
                            inc.severity,
                            inc.status,
                            inc.service_name,
                            inc.environment,
                            inc.stack_trace,
                            inc.event_count.unwrap_or(1),
                            inc.first_seen_at.unwrap_or(now),
                            inc.last_seen_at,
                            inc.external_url,
                            tags_json,
                            now
                        ],
                    )?;
                }
            }
        }
        tx.execute(
            "UPDATE observability_connections SET last_synced_at = ?1, updated_at = ?1 WHERE connection_id = ?2",
            params![now, conn.connection_id],
        )?;
        Ok(())
    })
}

pub struct IncidentFilter<'a> {
    pub workspace_id: &'a str,
    pub provider: Option<&'a str>,
    pub status: Option<&'a str>,
    pub query: Option<&'a str>,
}

/// Pulls fresh incidents from every matching connection (a failing provider is skipped), then
/// returns the stored incidents, newest first, filtered.
pub async fn list_incidents(db: &Db, secrets: &SecretStore, t: &dyn Transport, f: &IncidentFilter<'_>) -> Result<Vec<Incident>> {
    let query = f.query.filter(|q| !q.is_empty());
    let conns: Vec<ConnRow> = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM observability_connections WHERE workspace_id = ?1 AND (?2 IS NULL OR provider = ?2) ORDER BY rowid")?;
            let rows = stmt.query_map(params![f.workspace_id, f.provider], row_to_conn)?.collect();
            rows
        })
        .map_err(db_err)?;
    let now = now_ms();
    for row in &conns {
        let Some(credentials) = resolve(secrets, row) else { continue };
        let Ok(provider) = Provider::get(&row.connection.provider) else { continue };
        match provider.list_incidents(t, &credentials, query).await {
            Ok(remote) => {
                if let Err(e) = upsert_incidents(db, f.workspace_id, &row.connection, &remote, now) {
                    log::warn!("storing {} incidents failed: {e}", provider.as_str());
                }
            }
            Err(e) => log::warn!("listing {} incidents failed: {e}", provider.as_str()),
        }
    }

    let mut results: Vec<Incident> = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM observability_incidents WHERE workspace_id = ?1 ORDER BY last_seen_at DESC")?;
            let rows = stmt.query_map([f.workspace_id], row_to_incident)?.collect();
            rows
        })
        .map_err(db_err)?;
    if let Some(p) = f.provider {
        results.retain(|r| r.provider == p);
    }
    if let Some(s) = f.status {
        results.retain(|r| r.status == s);
    }
    if let Some(q) = query {
        let q = q.to_lowercase();
        results.retain(|r| matches_query(r, &q));
    }
    Ok(results)
}

/// The stored incident, with its stack trace refreshed from the provider when available.
pub async fn get_incident(db: &Db, secrets: &SecretStore, t: &dyn Transport, workspace_id: &str, incident_id: &str) -> Result<Incident> {
    let mut incident = find_incident(db, workspace_id, incident_id)?.ok_or_else(|| format!("Observability incident not found: {incident_id}"))?;
    if let Ok(Some(row)) = find_connection(db, None, &incident.connection_id) {
        if let (Some(credentials), Ok(provider)) = (resolve(secrets, &row), Provider::get(&incident.provider)) {
            match provider.get_incident(t, &credentials, &incident.external_id).await {
                Ok(fresh) => {
                    if let Some(trace) = fresh.stack_trace.filter(|s| !s.is_empty() && Some(s) != incident.stack_trace.as_ref()) {
                        let updated = db.with(|c| {
                            c.execute(
                                "UPDATE observability_incidents SET stack_trace = ?1, updated_at = ?2 WHERE incident_id = ?3",
                                params![trace, now_ms(), incident_id],
                            )
                        });
                        if let Err(e) = updated {
                            log::warn!("storing the refreshed stack trace failed: {e}");
                        }
                        incident.stack_trace = Some(trace);
                    }
                }
                Err(e) => log::debug!("incident refresh skipped: {e}"),
            }
        }
    }
    Ok(incident)
}

/// Updates the remote status (best-effort) and the stored incident.
pub async fn update_incident_status(db: &Db, secrets: &SecretStore, t: &dyn Transport, workspace_id: &str, incident_id: &str, status: &str) -> Result<Incident> {
    let mut incident = find_incident(db, workspace_id, incident_id)?.ok_or_else(|| format!("Observability incident not found: {incident_id}"))?;
    if let Ok(Some(row)) = find_connection(db, None, &incident.connection_id) {
        if let (Some(credentials), Ok(provider)) = (resolve(secrets, &row), Provider::get(&incident.provider)) {
            match provider.update_incident_status(t, &credentials, &incident.external_id, status).await {
                Ok(false) => log::warn!("{} refused the incident status update", provider.as_str()),
                Err(e) => log::warn!("remote incident status update failed: {e}"),
                Ok(true) => {}
            }
        }
    }
    db.with(|c| c.execute("UPDATE observability_incidents SET status = ?1, updated_at = ?2 WHERE incident_id = ?3", params![status, now_ms(), incident_id]))
        .map_err(db_err)?;
    incident.status = status.to_string();
    Ok(incident)
}

/// Mirrors `observabilityImportIncidentToTaskResponse`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub success: bool,
    pub task_id: String,
    pub task_title: String,
    pub proposal_created: bool,
}

/// Task description for an incident (untrusted text already redacted).
pub fn task_description(incident: &Incident, summary: &str, stack_trace: Option<&str>) -> String {
    let lines = [
        format!("**Observability Provider**: {} ({})", incident.provider.to_uppercase(), incident.external_id),
        format!("**Severity**: {}", incident.severity.to_uppercase()),
        format!(
            "**Service**: {} | **Env**: {}",
            incident.service_name.as_deref().filter(|s| !s.is_empty()).unwrap_or("default"),
            incident.environment.as_deref().filter(|s| !s.is_empty()).unwrap_or("production")
        ),
        format!("**Summary**: {summary}"),
        stack_trace.map(|t| format!("\n### Stack Trace / Diagnostics\n```\n{t}\n```")).unwrap_or_default(),
        incident.external_url.as_deref().filter(|u| !u.is_empty()).map(|u| format!("\n[View in {}]({u})", incident.provider)).unwrap_or_default(),
    ];
    lines.into_iter().filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n")
}

/// TASK-OBS-005: creates a CONFLUX task for the incident and records it in the Project Brain
/// as an incident pattern for agent context.
pub fn import_incident_to_task(db: &Db, workspace_id: &str, incident_id: &str, task_title: Option<&str>) -> Result<ImportResult> {
    let incident = find_incident(db, workspace_id, incident_id)?.ok_or_else(|| format!("Incident not found: {incident_id}"))?;
    let now = now_ms();
    let task_id = format!("task-obs-{now}-{}", short_id(8));
    let title = task_title.map(str::trim).filter(|t| !t.is_empty()).map(str::to_string).unwrap_or_else(|| format!("Triage Incident: {}", incident.title));

    let title = redact(&title);
    let summary = redact(&incident.summary);
    let stack_trace = incident.stack_trace.as_deref().filter(|s| !s.is_empty()).map(redact);
    let description = task_description(&incident, &summary, stack_trace.as_deref());
    let priority = match incident.severity.as_str() {
        "critical" => "high",
        "high" => "medium",
        _ => "low",
    };
    let labels = json!([incident.provider, incident.severity]).to_string();
    let project_id = project_id_for_workspace(db, workspace_id).map_err(db_err)?;

    db.tx(|tx| {
        tx.execute(
            "INSERT INTO conflux_tasks (task_id, project_id, workspace_id, title, description, status, priority, assignee, labels, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'todo', ?6, NULL, ?7, ?8, ?8)",
            params![task_id, project_id, workspace_id, title, description, priority, labels, now],
        )?;
        tx.execute("UPDATE observability_incidents SET imported_task_id = ?1, updated_at = ?2 WHERE incident_id = ?3", params![task_id, now, incident_id])
    })
    .map_err(db_err)?;

    // Brain ingestion is optional: a failure leaves the task in place.
    let workspace_known: bool = db
        .with(|c| c.query_row("SELECT 1 FROM project_workspaces WHERE workspace_id = ?1", [workspace_id], |_| Ok(())).optional())
        .map(|r| r.is_some())
        .unwrap_or(false);
    let mut proposal_created = false;
    if workspace_known {
        let service = incident.service_name.as_deref().filter(|s| !s.is_empty()).unwrap_or("service");
        let inserted = db.with(|c| {
            c.execute(
                "INSERT INTO project_brain (memory_id, project_id, workspace_id, knowledge_type, title, content, reason, source_type, source_id,
                   confidence, status, superseded_by, related_files_json, tags_json, metadata_json, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pattern', ?4, ?5, 'Ingested from external observability alert for agent context', 'incident', ?6,
                   0.95, 'active', NULL, '[]', ?7, ?8, ?9, ?9)",
                params![
                    format!("brain-obs-{now}-{}", short_id(6)),
                    project_id,
                    workspace_id,
                    format!("Production Incident: {title}"),
                    format!("Observed {} issue {} on {service}: {summary}", incident.provider, incident.external_id),
                    incident.external_id,
                    json!([incident.provider, incident.severity, "production-incident"]).to_string(),
                    json!({ "externalId": incident.external_id, "provider": incident.provider, "taskId": task_id }).to_string(),
                    now
                ],
            )
        });
        match inserted {
            Ok(_) => proposal_created = true,
            Err(e) => log::warn!("incident brain ingestion failed: {e}"),
        }
    }

    Ok(ImportResult { success: true, task_id, task_title: title, proposal_created })
}
