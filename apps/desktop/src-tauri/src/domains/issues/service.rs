//! Issue-tracker connections, task import and status sync (port of
//! `issues/issueTrackingService.ts`).
//!
//! Tokens live only in the secret store under `issue-token:<connectionId>`; the database keeps
//! the key reference and nothing token-bearing is ever returned.

use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;

use super::providers::{Credentials, ExternalIssue, ExternalProject, ProviderKind, SearchOptions};
use crate::db::{now_ms, Db};
use crate::domains::integrations::{iso_ms, Transport};
use crate::services::secrets::SecretStore;

/// Service errors carry a user-facing message; the handler picks the IPC error code.
pub type Result<T> = std::result::Result<T, String>;

fn db_err(e: rusqlite::Error) -> String {
    log::error!("issue tracking database error: {e}");
    "A local database operation failed.".into()
}

/// Mirrors `issueConnectionSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IssueConnection {
    pub id: String,
    pub provider: String,
    pub name: String,
    pub auth_type: String,
    pub status: String,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email_or_username: Option<String>,
    pub scopes: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// `confluxTaskSchema.externalLink`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskExternalLink {
    pub link_id: String,
    pub connection_id: String,
    pub provider: String,
    pub external_issue_id: String,
    pub external_issue_key: String,
    pub external_issue_url: String,
    pub sync_direction: String,
    pub last_synced_at: Option<i64>,
    pub sync_status: String,
}

/// Mirrors `confluxTaskSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConfluxTask {
    pub task_id: String,
    pub project_id: String,
    pub workspace_id: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub priority: String,
    pub assignee: Option<String>,
    pub labels: Vec<String>,
    pub external_link: Option<TaskExternalLink>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Mirrors `externalIssueLinkSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalIssueLink {
    pub link_id: String,
    pub task_id: String,
    pub connection_id: String,
    pub external_issue_id: String,
    pub external_issue_key: String,
    pub external_issue_url: String,
    pub sync_direction: String,
    pub last_synced_at: Option<i64>,
    pub sync_status: String,
}

/// Mirrors `issueSyncResultSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub synced_inbound: u64,
    pub synced_outbound: u64,
    pub conflicts: u64,
    pub timestamp: i64,
}

struct ConnRow {
    connection: IssueConnection,
    secret_key_ref: String,
}

fn row_to_conn(r: &Row<'_>) -> rusqlite::Result<ConnRow> {
    let scopes: String = r.get("scopes")?;
    let email: Option<String> = r.get("email_or_username")?;
    Ok(ConnRow {
        connection: IssueConnection {
            id: r.get("connection_id")?,
            provider: r.get("provider")?,
            name: r.get("name")?,
            auth_type: r.get("auth_type")?,
            status: r.get("status")?,
            base_url: r.get("base_url")?,
            email_or_username: email.filter(|e| !e.is_empty()),
            scopes: serde_json::from_str(&scopes).unwrap_or_default(),
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
        },
        secret_key_ref: r.get("secret_key_ref")?,
    })
}

fn find_connection(db: &Db, connection_id: &str) -> Result<Option<ConnRow>> {
    db.with(|c| c.query_row("SELECT * FROM issue_connections WHERE connection_id = ?1", [connection_id], row_to_conn).optional())
        .map_err(db_err)
}

/// Provider + credentials for a stored connection (`None` when the token is gone).
fn resolve(secrets: &SecretStore, row: &ConnRow) -> Result<Option<(ProviderKind, Credentials)>> {
    let Some(token) = secrets.get(&row.secret_key_ref) else { return Ok(None) };
    let provider = ProviderKind::get(&row.connection.provider)?;
    Ok(Some((
        provider,
        Credentials {
            auth_type: row.connection.auth_type.clone(),
            base_url: row.connection.base_url.clone(),
            token,
            email_or_username: row.connection.email_or_username.clone(),
        },
    )))
}

/// Connection + credentials, failing like the TS (`not found` / `missing from secret store`).
fn require_credentials(db: &Db, secrets: &SecretStore, connection_id: &str) -> Result<(ConnRow, ProviderKind, Credentials)> {
    let row = find_connection(db, connection_id)?.ok_or_else(|| format!("Connection {connection_id} not found"))?;
    let (provider, credentials) = resolve(secrets, &row)?.ok_or_else(|| "Credentials missing from secret store".to_string())?;
    Ok((row, provider, credentials))
}

pub fn list_connections(db: &Db) -> Result<Vec<IssueConnection>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM issue_connections ORDER BY rowid")?;
        let rows = stmt.query_map([], |r| row_to_conn(r).map(|row| row.connection))?.collect();
        rows
    })
    .map_err(db_err)
}

pub struct ConnectParams {
    pub provider: String,
    pub name: String,
    pub auth_type: String,
    pub base_url: String,
    pub token: String,
    pub email_or_username: Option<String>,
}

/// Verifies the token against the tracker, stores it in the secret store and records the
/// connection (without the token).
pub async fn connect(db: &Db, secrets: &SecretStore, t: &dyn Transport, p: ConnectParams) -> Result<IssueConnection> {
    let provider = ProviderKind::get(&p.provider)?;
    let credentials = Credentials { auth_type: p.auth_type.clone(), base_url: p.base_url.clone(), token: p.token, email_or_username: p.email_or_username.clone() };
    let test = provider.test_connection(t, &credentials).await;
    if !test.ok {
        return Err(format!(
            "Failed to connect to {}: {}",
            p.provider,
            test.message.filter(|m| !m.is_empty()).unwrap_or_else(|| "Authentication failed".into())
        ));
    }
    let connection_id = format!("issue-conn-{}", uuid::Uuid::new_v4());
    let secret_key_ref = format!("issue-token:{connection_id}");
    secrets.set(&secret_key_ref, &credentials.token).map_err(|e| {
        log::error!("storing the issue tracker token failed: {e}");
        "The token could not be stored securely.".to_string()
    })?;
    let now = now_ms();
    let base_url = p.base_url.trim().to_string();
    let inserted = db.with(|c| {
        c.execute(
            "INSERT INTO issue_connections (connection_id, provider, name, auth_type, status, base_url, email_or_username, scopes,
               secret_key_ref, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'connected', ?5, ?6, ?7, ?8, ?9, ?9)",
            params![
                connection_id,
                p.provider,
                p.name,
                p.auth_type,
                base_url,
                p.email_or_username,
                serde_json::to_string(&test.scopes).unwrap_or_else(|_| "[]".into()),
                secret_key_ref,
                now
            ],
        )
    });
    if let Err(e) = inserted {
        let _ = secrets.delete(&secret_key_ref);
        return Err(db_err(e));
    }
    Ok(IssueConnection {
        id: connection_id,
        provider: p.provider,
        name: p.name,
        auth_type: p.auth_type,
        status: "connected".into(),
        base_url,
        email_or_username: p.email_or_username.filter(|e| !e.is_empty()),
        scopes: test.scopes,
        created_at: now,
        updated_at: now,
    })
}

/// Removes the connection, its token and the external links that use it (tasks stay).
pub fn disconnect(db: &Db, secrets: &SecretStore, connection_id: &str) -> Result<bool> {
    let Some(row) = find_connection(db, connection_id)? else { return Ok(false) };
    secrets.delete(&row.secret_key_ref).map_err(|e| {
        log::error!("deleting the issue tracker token failed: {e}");
        "The stored token could not be removed.".to_string()
    })?;
    db.tx(|tx| {
        tx.execute("DELETE FROM external_issue_links WHERE connection_id = ?1", [connection_id])?;
        tx.execute("DELETE FROM issue_connections WHERE connection_id = ?1", [connection_id])
    })
    .map_err(db_err)?;
    Ok(true)
}

/// Re-tests a stored connection and records the new status.
pub async fn test_connection(db: &Db, secrets: &SecretStore, t: &dyn Transport, connection_id: &str) -> Result<(bool, Option<String>)> {
    let Some(row) = find_connection(db, connection_id)? else { return Ok((false, Some("Connection not found".into()))) };
    let Some((provider, credentials)) = resolve(secrets, &row)? else {
        return Ok((false, Some("Credentials not found in secret store".into())));
    };
    let res = provider.test_connection(t, &credentials).await;
    let status = if res.ok { "connected" } else { "error" };
    if status != row.connection.status {
        db.with(|c| c.execute("UPDATE issue_connections SET status = ?1, updated_at = ?2 WHERE connection_id = ?3", params![status, now_ms(), connection_id]))
            .map_err(db_err)?;
    }
    Ok((res.ok, res.message.filter(|m| !m.is_empty())))
}

pub async fn list_projects(db: &Db, secrets: &SecretStore, t: &dyn Transport, connection_id: &str) -> Result<Vec<ExternalProject>> {
    let (_, provider, credentials) = require_credentials(db, secrets, connection_id)?;
    provider.list_projects(t, &credentials).await
}

/// Searches one (or every) connection, newest first. A failing connection is skipped.
pub async fn search_issues(db: &Db, secrets: &SecretStore, t: &dyn Transport, connection_id: Option<&str>, o: &SearchOptions) -> Result<(Vec<ExternalIssue>, u64)> {
    let rows: Vec<ConnRow> = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM issue_connections WHERE ?1 IS NULL OR connection_id = ?1 ORDER BY rowid")?;
            let rows = stmt.query_map([connection_id], row_to_conn)?.collect();
            rows
        })
        .map_err(db_err)?;
    let mut all = Vec::new();
    let mut total = 0u64;
    for row in &rows {
        let Some((provider, credentials)) = resolve(secrets, row)? else { continue };
        match provider.search_issues(t, &credentials, o).await {
            Ok((issues, count)) => {
                total += count;
                all.extend(issues);
            }
            Err(e) => log::warn!("issue search failed for {}: {e}", provider.as_str()),
        }
    }
    all.sort_by_key(|i| std::cmp::Reverse(iso_ms(&i.updated_at).unwrap_or(0)));
    Ok((all, total))
}

pub struct ImportParams {
    pub workspace_id: String,
    pub connection_id: String,
    pub external_issue_id: String,
    pub sync_direction: Option<String>,
}

/// Fetches the external issue and creates (or refreshes) the linked CONFLUX task.
pub async fn import_task(db: &Db, secrets: &SecretStore, t: &dyn Transport, p: ImportParams) -> Result<(ConfluxTask, ExternalIssueLink)> {
    let (row, provider, credentials) = require_credentials(db, secrets, &p.connection_id)?;
    let issue = provider.get_issue(t, &credentials, &p.external_issue_id).await?;
    let direction = p.sync_direction.filter(|d| !d.is_empty()).unwrap_or_else(|| "bidirectional".into());
    let now = now_ms();
    let description = issue.description.clone().unwrap_or_default();

    let (project_id, task_id, link_id) = db
        .tx(|tx| {
            let project_id: String = tx
                .query_row("SELECT project_id FROM project_workspaces WHERE workspace_id = ?1", [&p.workspace_id], |r| r.get(0))
                .optional()?
                .filter(|s: &String| !s.is_empty())
                .unwrap_or_else(|| "proj-default".into());
            let existing: Option<(String, String)> = tx
                .query_row(
                    "SELECT task_id, link_id FROM external_issue_links WHERE connection_id = ?1 AND external_issue_id = ?2 LIMIT 1",
                    params![p.connection_id, issue.id],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((task_id, link_id)) = existing {
                tx.execute(
                    "UPDATE conflux_tasks SET title = ?1, description = ?2, status = ?3, priority = ?4, assignee = ?5, updated_at = ?6 WHERE task_id = ?7",
                    params![issue.title, description, issue.status, issue.priority, issue.assignee, now, task_id],
                )?;
                tx.execute(
                    "UPDATE external_issue_links SET external_issue_key = ?1, external_issue_url = ?2, sync_direction = ?3, last_synced_at = ?4,
                       sync_status = 'synced' WHERE link_id = ?5",
                    params![issue.key, issue.url, direction, now, link_id],
                )?;
                return Ok((project_id, task_id, link_id));
            }
            let short: String = uuid::Uuid::new_v4().to_string().chars().take(6).collect();
            let task_id = format!("tsk-{}-{short}", issue.key.to_lowercase());
            let link_id = format!("link-{}", uuid::Uuid::new_v4());
            tx.execute(
                "INSERT INTO conflux_tasks (task_id, project_id, workspace_id, title, description, status, priority, assignee, labels, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
                params![
                    task_id,
                    project_id,
                    p.workspace_id,
                    issue.title,
                    description,
                    issue.status,
                    issue.priority,
                    issue.assignee,
                    serde_json::to_string(&[&issue.project_key]).unwrap_or_else(|_| "[]".into()),
                    now
                ],
            )?;
            tx.execute(
                "INSERT INTO external_issue_links (link_id, task_id, connection_id, external_issue_id, external_issue_key, external_issue_url,
                   sync_direction, last_synced_at, sync_status, conflict_data)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'synced', NULL)",
                params![link_id, task_id, p.connection_id, issue.id, issue.key, issue.url, direction, now],
            )?;
            Ok((project_id, task_id, link_id))
        })
        .map_err(db_err)?;

    let task = ConfluxTask {
        task_id: task_id.clone(),
        project_id,
        workspace_id: p.workspace_id,
        title: issue.title.clone(),
        description,
        status: issue.status.into(),
        priority: issue.priority.into(),
        assignee: issue.assignee.clone(),
        labels: vec![issue.project_key.clone()],
        external_link: Some(TaskExternalLink {
            link_id: link_id.clone(),
            connection_id: p.connection_id.clone(),
            provider: row.connection.provider.clone(),
            external_issue_id: issue.id.clone(),
            external_issue_key: issue.key.clone(),
            external_issue_url: issue.url.clone(),
            sync_direction: direction.clone(),
            last_synced_at: Some(now),
            sync_status: "synced".into(),
        }),
        created_at: now,
        updated_at: now,
    };
    let link = ExternalIssueLink {
        link_id,
        task_id,
        connection_id: p.connection_id,
        external_issue_id: issue.id,
        external_issue_key: issue.key,
        external_issue_url: issue.url,
        sync_direction: direction,
        last_synced_at: Some(now),
        sync_status: "synced".into(),
    };
    Ok((task, link))
}

/// Tasks of a workspace (optionally by status) with their first external link.
pub fn list_tasks(db: &Db, workspace_id: &str, status: Option<&str>) -> Result<Vec<ConfluxTask>> {
    db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT task_id, project_id, workspace_id, title, description, status, priority, assignee, labels, created_at, updated_at
             FROM conflux_tasks WHERE workspace_id = ?1 AND (?2 IS NULL OR status = ?2) ORDER BY rowid",
        )?;
        let mut tasks: Vec<ConfluxTask> = stmt
            .query_map(params![workspace_id, status], |r| {
                let labels: String = r.get("labels")?;
                Ok(ConfluxTask {
                    task_id: r.get("task_id")?,
                    project_id: r.get("project_id")?,
                    workspace_id: r.get("workspace_id")?,
                    title: r.get("title")?,
                    description: r.get("description")?,
                    status: r.get("status")?,
                    priority: r.get("priority")?,
                    assignee: r.get("assignee")?,
                    labels: serde_json::from_str(&labels).unwrap_or_default(),
                    external_link: None,
                    created_at: r.get("created_at")?,
                    updated_at: r.get("updated_at")?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut link_stmt = c.prepare(
            "SELECT l.link_id, l.connection_id, COALESCE(NULLIF(ic.provider, ''), 'jira') AS provider, l.external_issue_id, l.external_issue_key,
               l.external_issue_url, l.sync_direction, l.last_synced_at, l.sync_status
             FROM external_issue_links l LEFT JOIN issue_connections ic ON ic.connection_id = l.connection_id
             WHERE l.task_id = ?1 ORDER BY l.rowid LIMIT 1",
        )?;
        for task in &mut tasks {
            task.external_link = link_stmt
                .query_row([&task.task_id], |r| {
                    Ok(TaskExternalLink {
                        link_id: r.get(0)?,
                        connection_id: r.get(1)?,
                        provider: r.get(2)?,
                        external_issue_id: r.get(3)?,
                        external_issue_key: r.get(4)?,
                        external_issue_url: r.get(5)?,
                        sync_direction: r.get(6)?,
                        last_synced_at: r.get(7)?,
                        sync_status: r.get(8)?,
                    })
                })
                .optional()?;
        }
        Ok(tasks)
    })
    .map_err(db_err)
}

#[derive(Debug, Clone, Default)]
pub struct UpdateParams {
    pub workspace_id: String,
    pub task_id: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<String>,
    pub priority: Option<String>,
    /// `Some(None)` clears the assignee.
    pub assignee: Option<Option<String>>,
    pub labels: Option<Vec<String>>,
    pub sync_to_external: Option<bool>,
}

struct LinkRow {
    link_id: String,
    connection_id: String,
    external_issue_id: String,
    sync_direction: String,
}

fn set_link_sync(db: &Db, link_id: &str, status: &str, synced_at: Option<i64>) -> Result<()> {
    db.with(|c| match synced_at {
        Some(at) => c.execute("UPDATE external_issue_links SET last_synced_at = ?1, sync_status = ?2 WHERE link_id = ?3", params![at, status, link_id]),
        None => c.execute("UPDATE external_issue_links SET sync_status = ?1 WHERE link_id = ?2", params![status, link_id]),
    })
    .map(|_| ())
    .map_err(db_err)
}

/// Updates a task; a status change is pushed to every non-inbound linked tracker unless
/// `syncToExternal` is `false`. A failed push marks that link `error`.
pub async fn update_task(db: &Db, secrets: &SecretStore, t: &dyn Transport, p: UpdateParams) -> Result<ConfluxTask> {
    let existing_status: String = db
        .with(|c| {
            c.query_row("SELECT status FROM conflux_tasks WHERE workspace_id = ?1 AND task_id = ?2", params![p.workspace_id, p.task_id], |r| r.get(0))
                .optional()
        })
        .map_err(db_err)?
        .ok_or_else(|| format!("Task {} not found", p.task_id))?;
    let now = now_ms();
    let labels = p.labels.as_ref().map(|l| serde_json::to_string(l).unwrap_or_else(|_| "[]".into()));
    let (set_assignee, assignee) = match &p.assignee {
        Some(a) => (1, a.clone()),
        None => (0, None),
    };
    db.with(|c| {
        c.execute(
            "UPDATE conflux_tasks SET title = COALESCE(?1, title), description = COALESCE(?2, description), status = COALESCE(?3, status),
               priority = COALESCE(?4, priority), assignee = CASE WHEN ?5 = 1 THEN ?6 ELSE assignee END, labels = COALESCE(?7, labels),
               updated_at = ?8
             WHERE task_id = ?9",
            params![p.title, p.description, p.status, p.priority, set_assignee, assignee, labels, now, p.task_id],
        )
    })
    .map_err(db_err)?;

    let new_status = p.status.clone().unwrap_or(existing_status.clone());
    if p.sync_to_external != Some(false) && p.status.as_deref().is_some_and(|s| s != existing_status) {
        let links: Vec<LinkRow> = db
            .with(|c| {
                let mut stmt = c.prepare("SELECT link_id, connection_id, external_issue_id, sync_direction FROM external_issue_links WHERE task_id = ?1 ORDER BY rowid")?;
                let rows = stmt
                    .query_map([&p.task_id], |r| Ok(LinkRow { link_id: r.get(0)?, connection_id: r.get(1)?, external_issue_id: r.get(2)?, sync_direction: r.get(3)? }))?
                    .collect();
                rows
            })
            .map_err(db_err)?;
        for link in links.iter().filter(|l| l.sync_direction != "inbound") {
            let pushed: Result<bool> = async {
                let Some(row) = find_connection(db, &link.connection_id)? else { return Ok(false) };
                let Some((provider, credentials)) = resolve(secrets, &row)? else { return Ok(false) };
                provider.update_issue_status(t, &credentials, &link.external_issue_id, &new_status).await?;
                Ok(true)
            }
            .await;
            match pushed {
                Ok(true) => set_link_sync(db, &link.link_id, "synced", Some(now))?,
                Ok(false) => {}
                Err(e) => {
                    log::warn!("pushing the issue status failed: {e}");
                    set_link_sync(db, &link.link_id, "error", None)?;
                }
            }
        }
    }

    list_tasks(db, &p.workspace_id, None)?
        .into_iter()
        .find(|task| task.task_id == p.task_id)
        .ok_or_else(|| "Failed to retrieve updated task".to_string())
}

fn inbound(workspace_id: &str, task_id: &str, status: &str) -> UpdateParams {
    UpdateParams {
        workspace_id: workspace_id.into(),
        task_id: task_id.into(),
        status: Some(status.into()),
        sync_to_external: Some(false),
        ..Default::default()
    }
}

/// Reconciles task status with the linked trackers according to each link's sync direction.
/// Bidirectional links favour whichever side changed since the last sync; when both did, the
/// newer side wins and the conflict is counted.
pub async fn sync_status(db: &Db, secrets: &SecretStore, t: &dyn Transport, workspace_id: &str, task_id: Option<&str>) -> Result<SyncResult> {
    let tasks = list_tasks(db, workspace_id, None)?;
    let mut result = SyncResult { synced_inbound: 0, synced_outbound: 0, conflicts: 0, timestamp: now_ms() };
    let now = result.timestamp;
    for task in tasks.iter().filter(|task| task_id.is_none_or(|id| id == task.task_id)) {
        let Some(link) = &task.external_link else { continue };
        let Some(row) = find_connection(db, &link.connection_id)? else { continue };
        let Some((provider, credentials)) = resolve(secrets, &row)? else { continue };

        let outcome: Result<()> = async {
            let external = provider.get_issue(t, &credentials, &link.external_issue_id).await?;
            if external.status == task.status {
                return Ok(());
            }
            let push = || provider.update_issue_status(t, &credentials, &link.external_issue_id, &task.status);
            match link.sync_direction.as_str() {
                "inbound" => {
                    update_task(db, secrets, t, inbound(workspace_id, &task.task_id, external.status)).await?;
                    result.synced_inbound += 1;
                }
                "outbound" => {
                    push().await?;
                    result.synced_outbound += 1;
                }
                _ => {
                    let external_updated = iso_ms(&external.updated_at).unwrap_or(0);
                    let local_updated = task.updated_at;
                    let last_synced = link.last_synced_at.unwrap_or(0);
                    if external_updated > last_synced && local_updated <= last_synced {
                        update_task(db, secrets, t, inbound(workspace_id, &task.task_id, external.status)).await?;
                        result.synced_inbound += 1;
                    } else if local_updated > last_synced && external_updated <= last_synced {
                        push().await?;
                        result.synced_outbound += 1;
                    } else {
                        if local_updated >= external_updated {
                            push().await?;
                            result.synced_outbound += 1;
                        } else {
                            update_task(db, secrets, t, inbound(workspace_id, &task.task_id, external.status)).await?;
                            result.synced_inbound += 1;
                        }
                        result.conflicts += 1;
                    }
                }
            }
            Ok(())
        }
        .await;
        match outcome {
            Ok(()) => set_link_sync(db, &link.link_id, "synced", Some(now))?,
            Err(e) => {
                log::warn!("issue status sync failed for {}: {e}", task.task_id);
                set_link_sync(db, &link.link_id, "error", None)?;
            }
        }
    }
    Ok(result)
}
