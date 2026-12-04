//! Channel management and notification dispatch (port of
//! `communication/communicationService.ts`).
//!
//! The destination (webhook) URL is stored only in the secret store under
//! `comm:url:<channelId>`; the database and every response keep a masked display form
//! (`https://hooks.slack.com/***`).

use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;

use super::providers::{NotificationField, NotificationPayload, ProviderKind, SendResult, TestResult};
use crate::db::{now_ms, Db};
use crate::domains::checks::parse_string_list;
use crate::domains::integrations::Transport;
use crate::services::audit::{self, Actor};
use crate::services::redact::redact;
use crate::services::secrets::SecretStore;
use crate::services::ssrf;

/// Service errors carry a user-facing message; the handler picks the IPC error code.
pub type Result<T> = std::result::Result<T, String>;

fn db_err(e: rusqlite::Error) -> String {
    log::error!("communication database error: {e}");
    "A local database operation failed.".into()
}

/// Mirrors `communicationChannelSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub channel_id: String,
    pub workspace_id: String,
    pub provider: String,
    pub name: String,
    pub destination_url: String,
    pub enabled_events: Vec<String>,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_notified_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Mirrors `communicationDispatchLogSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DispatchLog {
    pub dispatch_id: String,
    pub channel_id: String,
    pub workspace_id: String,
    pub event_type: String,
    pub title: String,
    pub payload_json: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status_code: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub dispatched_at: i64,
}

/// Mirrors `communicationDispatchNotificationResponse`.
#[derive(Debug, Clone, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DispatchResult {
    pub delivered_count: u64,
    pub failed_count: u64,
    pub dispatches: Vec<DispatchLog>,
}

/// What the agent runtime, approvals and verification hand to [`dispatch_notification`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Notification {
    /// One of [`super::providers::EVENT_TYPES`].
    pub event_type: String,
    pub title: String,
    pub description: String,
    /// `critical` | `high` | `medium` | `low`.
    pub severity: Option<String>,
    pub fields: Option<Vec<NotificationField>>,
    pub action_url: Option<String>,
}

struct ChannelRow {
    channel: Channel,
    secret_key_ref: String,
}

fn row_to_channel(r: &Row<'_>) -> rusqlite::Result<ChannelRow> {
    let events: String = r.get("enabled_events_json")?;
    Ok(ChannelRow {
        channel: Channel {
            channel_id: r.get("channel_id")?,
            workspace_id: r.get("workspace_id")?,
            provider: r.get("provider")?,
            name: r.get("name")?,
            destination_url: r.get("destination_url")?,
            enabled_events: parse_string_list(&events),
            status: r.get("status")?,
            last_notified_at: r.get("last_notified_at")?,
            last_error: r.get("last_error")?,
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
        },
        secret_key_ref: r.get("secret_key_ref")?,
    })
}

fn row_to_dispatch(r: &Row<'_>) -> rusqlite::Result<DispatchLog> {
    Ok(DispatchLog {
        dispatch_id: r.get("dispatch_id")?,
        channel_id: r.get("channel_id")?,
        workspace_id: r.get("workspace_id")?,
        event_type: r.get("event_type")?,
        title: r.get("title")?,
        payload_json: r.get("payload_json")?,
        status: r.get("status")?,
        http_status_code: r.get("http_status_code")?,
        error: r.get("error")?,
        dispatched_at: r.get("dispatched_at")?,
    })
}

fn find_channel(db: &Db, workspace_id: &str, channel_id: &str) -> Result<Option<ChannelRow>> {
    db.with(|c| {
        c.query_row("SELECT * FROM communication_channels WHERE workspace_id = ?1 AND channel_id = ?2", params![workspace_id, channel_id], row_to_channel)
            .optional()
    })
    .map_err(db_err)
}

/// `sanitizeDisplayUrl`: scheme and host only (`https://hooks.slack.com/***`).
pub fn sanitize_display_url(url: &str) -> String {
    match url::Url::parse(url) {
        Ok(u) if u.host_str().is_some() => {
            let host = u.host_str().unwrap_or_default();
            match u.port() {
                Some(port) => format!("{}://{host}:{port}/***", u.scheme()),
                None => format!("{}://{host}/***", u.scheme()),
            }
        }
        _ => "https://***".into(),
    }
}

/// Destinations are user-supplied endpoints: they must pass the SSRF checks.
pub fn validate_destination(url: &str) -> Result<()> {
    ssrf::validate_target(url.trim(), ssrf::Options::STRICT).map(|_| ()).map_err(|reason| format!("Destination URL is not allowed: {reason}"))
}

fn short_uuid() -> String {
    uuid::Uuid::new_v4().to_string()[..8].to_string()
}

fn audit_quiet(db: &Db, workspace_id: &str, user_id: &str, action: &str, channel: &Channel) {
    audit::record_quiet(
        db,
        audit::Record {
            workspace_id,
            category: "integration",
            action,
            actor: Actor::user(user_id),
            status: "success",
            resource_id: Some(&channel.channel_id),
            resource_type: Some("communication_channel"),
            metadata: serde_json::json!({ "provider": channel.provider, "name": channel.name }),
        },
    );
}

pub fn list_channels(db: &Db, workspace_id: &str) -> Result<Vec<Channel>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM communication_channels WHERE workspace_id = ?1 ORDER BY created_at DESC, rowid DESC")?;
        let rows = stmt.query_map([workspace_id], |r| row_to_channel(r).map(|row| row.channel))?.collect();
        rows
    })
    .map_err(db_err)
}

pub struct CreateParams {
    pub provider: String,
    pub name: String,
    pub destination_url: String,
    pub enabled_events: Vec<String>,
}

pub fn create_channel(db: &Db, secrets: &SecretStore, user_id: &str, workspace_id: &str, p: CreateParams) -> Result<Channel> {
    let destination = p.destination_url.trim();
    validate_destination(destination)?;
    let now = now_ms();
    let channel_id = format!("comm-chan-{now}-{}", short_uuid());
    let secret_key_ref = format!("comm:url:{channel_id}");
    secrets.set(&secret_key_ref, destination).map_err(|e| {
        log::error!("storing the webhook URL failed: {e}");
        "The destination URL could not be stored securely.".to_string()
    })?;
    let channel = Channel {
        channel_id: channel_id.clone(),
        workspace_id: workspace_id.into(),
        provider: p.provider,
        name: p.name.trim().into(),
        destination_url: sanitize_display_url(destination),
        enabled_events: p.enabled_events,
        status: "active".into(),
        last_notified_at: None,
        last_error: None,
        created_at: now,
        updated_at: now,
    };
    let inserted = db.with(|c| {
        c.execute(
            "INSERT INTO communication_channels (channel_id, workspace_id, provider, name, destination_url, secret_key_ref,
               enabled_events_json, status, last_notified_at, last_error, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'active', NULL, NULL, ?8, ?8)",
            params![
                channel.channel_id,
                channel.workspace_id,
                channel.provider,
                channel.name,
                channel.destination_url,
                secret_key_ref,
                serde_json::to_string(&channel.enabled_events).unwrap_or_else(|_| "[]".into()),
                now
            ],
        )
    });
    if let Err(e) = inserted {
        let _ = secrets.delete(&secret_key_ref);
        return Err(db_err(e));
    }
    audit_quiet(db, workspace_id, user_id, "communication.channel.create", &channel);
    Ok(channel)
}

#[derive(Default)]
pub struct UpdateParams {
    pub name: Option<String>,
    pub destination_url: Option<String>,
    pub enabled_events: Option<Vec<String>>,
    pub status: Option<String>,
}

pub fn update_channel(db: &Db, secrets: &SecretStore, user_id: &str, workspace_id: &str, channel_id: &str, u: UpdateParams) -> Result<Channel> {
    let existing = find_channel(db, workspace_id, channel_id)?.ok_or_else(|| format!("Communication channel not found: {channel_id}"))?;
    let destination = u.destination_url.as_deref().map(str::trim).filter(|d| !d.is_empty());
    if let Some(d) = destination {
        validate_destination(d)?;
    }
    let now = now_ms();
    let mut channel = existing.channel;
    if let Some(name) = u.name {
        channel.name = name.trim().into();
    }
    if let Some(d) = destination {
        secrets.set(&existing.secret_key_ref, d).map_err(|e| {
            log::error!("storing the webhook URL failed: {e}");
            "The destination URL could not be stored securely.".to_string()
        })?;
        channel.destination_url = sanitize_display_url(d);
    }
    if let Some(events) = u.enabled_events {
        channel.enabled_events = events;
    }
    if let Some(status) = u.status {
        channel.status = status;
    }
    channel.updated_at = now;
    db.with(|c| {
        c.execute(
            "UPDATE communication_channels SET name = ?1, destination_url = ?2, enabled_events_json = ?3, status = ?4, updated_at = ?5
             WHERE channel_id = ?6",
            params![
                channel.name,
                channel.destination_url,
                serde_json::to_string(&channel.enabled_events).unwrap_or_else(|_| "[]".into()),
                channel.status,
                now,
                channel_id
            ],
        )
    })
    .map_err(db_err)?;
    let action = if destination.is_some() { "communication.channel.destination_change" } else { "communication.channel.update" };
    audit_quiet(db, workspace_id, user_id, action, &channel);
    Ok(channel)
}

pub fn delete_channel(db: &Db, secrets: &SecretStore, user_id: &str, workspace_id: &str, channel_id: &str) -> Result<bool> {
    let Some(existing) = find_channel(db, workspace_id, channel_id)? else { return Ok(false) };
    if let Err(e) = secrets.delete(&existing.secret_key_ref) {
        log::warn!("deleting the webhook URL secret failed: {e}");
    }
    db.tx(|tx| {
        tx.execute("DELETE FROM communication_dispatches WHERE channel_id = ?1", [channel_id])?;
        tx.execute("DELETE FROM communication_channels WHERE channel_id = ?1", [channel_id])
    })
    .map_err(db_err)?;
    audit_quiet(db, workspace_id, user_id, "communication.channel.delete", &existing.channel);
    Ok(true)
}

pub async fn test_channel(db: &Db, secrets: &SecretStore, transport: &dyn Transport, workspace_id: &str, channel_id: &str) -> Result<TestResult> {
    let Some(row) = find_channel(db, workspace_id, channel_id)? else {
        return Ok(TestResult { ok: false, message: Some("Channel not found".into()) });
    };
    let Some(webhook_url) = secrets.get(&row.secret_key_ref) else {
        return Ok(TestResult { ok: false, message: Some("Webhook URL secret could not be retrieved".into()) });
    };
    let Some(provider) = ProviderKind::parse(&row.channel.provider) else {
        return Ok(TestResult { ok: false, message: Some(format!("Unsupported provider type: {}", row.channel.provider)) });
    };
    let result = provider.test_connection(transport, &webhook_url).await;
    let now = now_ms();
    let last_error = if result.ok { None } else { Some(result.message.clone().unwrap_or_else(|| "Failed to connect".into())) };
    db.with(|c| {
        c.execute(
            "UPDATE communication_channels SET status = ?1, last_notified_at = ?2, last_error = ?3, updated_at = ?2 WHERE channel_id = ?4",
            params![if result.ok { "active" } else { "failing" }, now, last_error, channel_id],
        )
    })
    .map_err(db_err)?;
    Ok(result)
}

/// TASK-COMMS-003..005: sends `n` to every enabled channel of the workspace that subscribes to
/// its event type, records one dispatch row per attempt and updates each channel's health.
/// Titles, descriptions and fields are redacted before they are stored or sent.
pub async fn dispatch_notification(db: &Db, secrets: &SecretStore, transport: &dyn Transport, workspace_id: &str, n: Notification) -> Result<DispatchResult> {
    let channels: Vec<ChannelRow> = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM communication_channels WHERE workspace_id = ?1 ORDER BY rowid")?;
            let rows = stmt.query_map([workspace_id], row_to_channel)?.collect();
            rows
        })
        .map_err(db_err)?;
    let matching: Vec<ChannelRow> = channels
        .into_iter()
        .filter(|ch| ch.channel.status != "disabled" && ch.channel.enabled_events.iter().any(|e| *e == n.event_type))
        .collect();
    if matching.is_empty() {
        return Ok(DispatchResult::default());
    }

    let workspace_name = db
        .with(|c| c.query_row("SELECT workspace_name FROM project_workspaces WHERE workspace_id = ?1", [workspace_id], |r| r.get::<_, String>(0)).optional())
        .ok()
        .flatten()
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "Conflux Workspace".into());

    let title = redact(&n.title);
    let payload = NotificationPayload {
        event_type: n.event_type.clone(),
        workspace_name,
        title: title.clone(),
        description: redact(&n.description),
        severity: n.severity.filter(|s| !s.is_empty()),
        fields: n.fields.map(|fs| fs.into_iter().map(|f| NotificationField { label: redact(&f.label), value: redact(&f.value) }).collect()),
        action_url: n.action_url.filter(|u| !u.is_empty()),
        timestamp: Some(now_ms()),
    };
    let payload_json = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into());

    let mut result = DispatchResult::default();
    for ch in matching {
        let Some(provider) = ProviderKind::parse(&ch.channel.provider) else { continue };
        let Some(webhook_url) = secrets.get(&ch.secret_key_ref) else {
            result.failed_count += 1;
            continue;
        };
        let dispatched_at = now_ms();
        let dispatch_id = format!("disp-{dispatched_at}-{}", short_uuid());
        let SendResult { ok, status_code, error } = provider.send_notification(transport, &webhook_url, &payload).await;
        if ok {
            result.delivered_count += 1;
        } else {
            result.failed_count += 1;
        }
        let log = DispatchLog {
            dispatch_id,
            channel_id: ch.channel.channel_id.clone(),
            workspace_id: workspace_id.into(),
            event_type: n.event_type.clone(),
            title: title.clone(),
            payload_json: payload_json.clone(),
            status: if ok { "delivered" } else { "failed" }.into(),
            http_status_code: status_code.map(i64::from),
            error,
            dispatched_at,
        };
        let channel_error = if ok { None } else { Some(log.error.clone().unwrap_or_else(|| "Dispatch failed".into())) };
        db.tx(|tx| {
            tx.execute(
                "INSERT INTO communication_dispatches (dispatch_id, channel_id, workspace_id, event_type, title, payload_json, status,
                   http_status_code, error, dispatched_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
                params![
                    log.dispatch_id,
                    log.channel_id,
                    log.workspace_id,
                    log.event_type,
                    log.title,
                    log.payload_json,
                    log.status,
                    log.http_status_code,
                    log.error,
                    log.dispatched_at
                ],
            )?;
            tx.execute(
                "UPDATE communication_channels SET last_notified_at = ?1, status = ?2, last_error = ?3, updated_at = ?1 WHERE channel_id = ?4",
                params![dispatched_at, if ok { "active" } else { "failing" }, channel_error, log.channel_id],
            )
        })
        .map_err(db_err)?;
        result.dispatches.push(log);
    }
    Ok(result)
}

pub fn list_dispatches(db: &Db, workspace_id: &str, channel_id: Option<&str>, limit: i64) -> Result<Vec<DispatchLog>> {
    db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT * FROM communication_dispatches WHERE workspace_id = ?1 AND (?2 IS NULL OR channel_id = ?2)
             ORDER BY dispatched_at DESC, rowid DESC LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![workspace_id, channel_id, limit], row_to_dispatch)?.collect();
        rows
    })
    .map_err(db_err)
}
