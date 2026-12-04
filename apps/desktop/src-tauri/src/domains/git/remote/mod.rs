//! Remote Git hosts (port of `git/remote/remoteRepoDiscoveryService.ts` and
//! `remoteSyncService.ts`): provider connections, repository discovery, workspace links and
//! metadata sync. Tokens live only in the secret store under `git-token:<connectionId>`; the
//! database keeps the key reference, and nothing token-bearing is ever returned.

pub mod providers;

use once_cell::sync::Lazy;
use regex::Regex;
use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;

use self::providers::{Credentials, DiscoveryOptions, ProviderKind, RemoteRepository};
use crate::db::{now_ms, Db};
use crate::services::secrets::SecretStore;

/// Service errors carry a user-facing message; the handler picks the IPC error code.
pub type Result<T> = std::result::Result<T, String>;

fn db_err(e: rusqlite::Error) -> String {
    log::error!("git remote database error: {e}");
    "A local database operation failed.".into()
}

/// Mirrors `gitRemoteConnectionSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    pub provider: String,
    pub name: String,
    pub auth_type: String,
    pub status: String,
    pub username: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instance_url: Option<String>,
    pub scopes: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

struct ConnRow {
    connection: Connection,
    secret_key_ref: String,
    instance_url: Option<String>,
    username: String,
}

fn non_empty(s: Option<String>) -> Option<String> {
    s.filter(|v| !v.is_empty())
}

fn row_to_conn(r: &Row<'_>) -> rusqlite::Result<ConnRow> {
    let scopes: String = r.get("scopes")?;
    let instance_url: Option<String> = r.get("instance_url")?;
    let username: String = r.get("username")?;
    Ok(ConnRow {
        connection: Connection {
            id: r.get("connection_id")?,
            provider: r.get("provider")?,
            name: r.get("name")?,
            auth_type: r.get("auth_type")?,
            status: r.get("status")?,
            username: username.clone(),
            display_name: non_empty(r.get("display_name")?),
            avatar_url: non_empty(r.get("avatar_url")?),
            instance_url: non_empty(instance_url.clone()),
            scopes: serde_json::from_str(&scopes).unwrap_or_default(),
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
        },
        secret_key_ref: r.get("secret_key_ref")?,
        instance_url,
        username,
    })
}

fn find_connection(db: &Db, connection_id: &str) -> Result<Option<ConnRow>> {
    db.with(|c| c.query_row("SELECT * FROM git_remote_connections WHERE connection_id = ?1", [connection_id], row_to_conn).optional())
        .map_err(db_err)
}

/// Provider + credentials for a stored connection (`None` when the token is gone).
fn resolve(secrets: &SecretStore, row: &ConnRow) -> Result<Option<(ProviderKind, Credentials)>> {
    let provider = ProviderKind::parse(&row.connection.provider)
        .ok_or_else(|| format!("Git remote provider '{}' is not registered.", row.connection.provider))?;
    Ok(secrets.get(&row.secret_key_ref).map(|token| {
        (
            provider,
            Credentials {
                auth_type: row.connection.auth_type.clone(),
                token,
                username: non_empty(Some(row.username.clone())),
                instance_url: non_empty(row.instance_url.clone()),
            },
        )
    }))
}

static REPO_FULL_NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)+$").expect("valid regex"));

/// `owner/repo` (GitLab: `group/sub/project`). The name is placed in API URL paths, so
/// anything that could change the request path (`..`, `?`, `#`, `%`) is refused.
pub fn valid_repo_full_name(name: &str) -> bool {
    name.len() <= 512 && REPO_FULL_NAME.is_match(name) && !name.split('/').any(|s| s == "." || s == "..")
}

/// Custom host URLs must be plain http(s) URLs without embedded credentials.
pub fn valid_instance_url(url: &str) -> bool {
    match url::Url::parse(url.trim()) {
        Ok(u) => matches!(u.scheme(), "https" | "http") && u.host_str().is_some() && u.username().is_empty() && u.password().is_none(),
        Err(_) => false,
    }
}

pub struct ConnectParams {
    pub provider: ProviderKind,
    pub name: String,
    pub auth_type: String,
    pub token: String,
    pub username: Option<String>,
    pub instance_url: Option<String>,
}

/// Verifies the token against the host, stores it in the secret store and records the
/// connection (without the token).
pub async fn connect(db: &Db, secrets: &SecretStore, p: ConnectParams) -> Result<Connection> {
    let credentials = Credentials { auth_type: p.auth_type.clone(), token: p.token, username: p.username.clone(), instance_url: p.instance_url.clone() };
    let test = p.provider.test_connection(&credentials).await;
    if !test.ok {
        return Err(format!(
            "Failed to connect to {}: {}",
            p.provider.as_str(),
            test.message.filter(|m| !m.is_empty()).unwrap_or_else(|| "Authentication failed".into())
        ));
    }
    let connection_id = format!("conn-{}", uuid::Uuid::new_v4());
    let secret_key_ref = format!("git-token:{connection_id}");
    secrets.set(&secret_key_ref, &credentials.token).map_err(|e| {
        log::error!("storing the git token failed: {e}");
        "The token could not be stored securely.".to_string()
    })?;

    let now = now_ms();
    let username = non_empty(Some(test.username)).or(p.username).unwrap_or_else(|| "unknown".into());
    let inserted = db.with(|c| {
        c.execute(
            "INSERT INTO git_remote_connections (connection_id, provider, name, auth_type, status, username, display_name, avatar_url,
               instance_url, scopes, secret_key_ref, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, 'connected', ?5, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
            params![
                connection_id,
                p.provider.as_str(),
                p.name,
                p.auth_type,
                username,
                test.avatar_url,
                p.instance_url,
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
    Ok(Connection {
        id: connection_id,
        provider: p.provider.as_str().into(),
        name: p.name,
        auth_type: p.auth_type,
        status: "connected".into(),
        username: username.clone(),
        display_name: Some(username),
        avatar_url: test.avatar_url,
        instance_url: non_empty(p.instance_url),
        scopes: test.scopes,
        created_at: now,
        updated_at: now,
    })
}

/// Removes the connection, its token and any workspace links that use it.
pub fn disconnect(db: &Db, secrets: &SecretStore, connection_id: &str) -> Result<bool> {
    let Some(row) = find_connection(db, connection_id)? else { return Ok(false) };
    secrets.delete(&row.secret_key_ref).map_err(|e| {
        log::error!("deleting the git token failed: {e}");
        "The stored token could not be removed.".to_string()
    })?;
    db.tx(|tx| {
        tx.execute("DELETE FROM git_remote_repo_links WHERE connection_id = ?1", [connection_id])?;
        tx.execute("DELETE FROM git_remote_connections WHERE connection_id = ?1", [connection_id])
    })
    .map_err(db_err)?;
    Ok(true)
}

pub fn list_connections(db: &Db) -> Result<Vec<Connection>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM git_remote_connections ORDER BY rowid")?;
        let rows = stmt.query_map([], |r| row_to_conn(r).map(|row| row.connection))?.collect();
        rows
    })
    .map_err(db_err)
}

/// Re-tests a stored connection and records the new status.
pub async fn test_connection(db: &Db, secrets: &SecretStore, connection_id: &str) -> Result<(bool, Option<String>)> {
    let Some(row) = find_connection(db, connection_id)? else { return Ok((false, Some("Connection not found".into()))) };
    let Some((provider, credentials)) = resolve(secrets, &row)? else {
        return Ok((false, Some("Credentials not found in secret store".into())));
    };
    let res = provider.test_connection(&credentials).await;
    let status = if res.ok { "connected" } else { "error" };
    if status != row.connection.status {
        db.with(|c| c.execute("UPDATE git_remote_connections SET status = ?1, updated_at = ?2 WHERE connection_id = ?3", params![status, now_ms(), connection_id]))
            .map_err(db_err)?;
    }
    Ok((res.ok, res.message.filter(|m| !m.is_empty())))
}

/// Lists repositories across one or all connections, newest activity first. A failing
/// provider is skipped so the others still show.
pub async fn discover_repositories(db: &Db, secrets: &SecretStore, connection_id: Option<&str>, options: &DiscoveryOptions) -> Result<(Vec<RemoteRepository>, u64)> {
    let rows: Vec<ConnRow> = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM git_remote_connections WHERE ?1 IS NULL OR connection_id = ?1 ORDER BY rowid")?;
            let rows = stmt.query_map([connection_id], row_to_conn)?.collect();
            rows
        })
        .map_err(db_err)?;
    let mut all = Vec::new();
    let mut total = 0u64;
    for row in &rows {
        let Some((provider, credentials)) = resolve(secrets, row)? else { continue };
        match provider.list_repositories(&credentials, options).await {
            Ok((repos, count)) => {
                total += count;
                all.extend(repos.into_iter().map(|r| RemoteRepository { connection_id: row.connection.id.clone(), ..r }));
            }
            Err(e) => log::warn!("repository discovery failed for {}: {e}", provider.as_str()),
        }
    }
    let ts = |s: &str| chrono::DateTime::parse_from_rfc3339(s).map(|d| d.timestamp_millis()).unwrap_or(i64::MIN);
    all.sort_by_key(|r| std::cmp::Reverse(ts(&r.updated_at)));
    Ok((all, total))
}

pub async fn get_repository(db: &Db, secrets: &SecretStore, connection_id: &str, full_name: &str) -> Result<RemoteRepository> {
    let row = find_connection(db, connection_id)?.ok_or_else(|| format!("Connection {connection_id} not found."))?;
    let (provider, credentials) = resolve(secrets, &row)?.ok_or_else(|| "Credentials missing from secret store.".to_string())?;
    let repo = provider.get_repository(&credentials, full_name).await?;
    Ok(RemoteRepository { connection_id: connection_id.into(), ..repo })
}

/// Mirrors `gitRemoteRepoLinkSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoLink {
    pub workspace_id: String,
    pub connection_id: String,
    pub repo_full_name: String,
    pub remote_url: String,
    pub default_branch: String,
    pub last_synced_at: Option<i64>,
}

pub fn link_workspace(db: &Db, workspace_id: &str, connection_id: &str, repo_full_name: &str, remote_url: &str, default_branch: Option<&str>) -> Result<RepoLink> {
    if find_connection(db, connection_id)?.is_none() {
        return Err(format!("Connection {connection_id} not found."));
    }
    let default_branch = default_branch.filter(|b| !b.is_empty()).unwrap_or("main");
    db.with(|c| {
        c.execute(
            "INSERT INTO git_remote_repo_links (workspace_id, connection_id, repo_full_name, remote_url, default_branch, last_synced_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL)
             ON CONFLICT(workspace_id) DO UPDATE SET connection_id = excluded.connection_id, repo_full_name = excluded.repo_full_name,
               remote_url = excluded.remote_url, default_branch = excluded.default_branch",
            params![workspace_id, connection_id, repo_full_name, remote_url, default_branch],
        )
    })
    .map_err(db_err)?;
    Ok(RepoLink {
        workspace_id: workspace_id.into(),
        connection_id: connection_id.into(),
        repo_full_name: repo_full_name.into(),
        remote_url: remote_url.into(),
        default_branch: default_branch.into(),
        last_synced_at: None,
    })
}

pub fn get_workspace_link(db: &Db, workspace_id: &str) -> Result<Option<RepoLink>> {
    db.with(|c| {
        c.query_row("SELECT * FROM git_remote_repo_links WHERE workspace_id = ?1", [workspace_id], |r| {
            Ok(RepoLink {
                workspace_id: r.get("workspace_id")?,
                connection_id: r.get("connection_id")?,
                repo_full_name: r.get("repo_full_name")?,
                remote_url: r.get("remote_url")?,
                default_branch: r.get("default_branch")?,
                last_synced_at: r.get("last_synced_at")?,
            })
        })
        .optional()
    })
    .map_err(db_err)
}

/// Mirrors `gitRemoteSyncResultSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub connection_id: String,
    pub repo_full_name: String,
    pub synced_prs: u64,
    pub synced_checks: u64,
    pub synced_branches: u64,
    pub timestamp: i64,
}

fn parse_ms(s: &str, fallback: i64) -> i64 {
    chrono::DateTime::parse_from_rfc3339(s).map(|d| d.timestamp_millis()).ok().filter(|ms| *ms != 0).unwrap_or(fallback)
}

/// Pulls remote PRs, branches and (for up to five branch heads) checks into the local tables.
pub async fn sync_metadata(db: &Db, secrets: &SecretStore, workspace_id: &str, connection_id: Option<&str>, repo_full_name: Option<&str>) -> Result<SyncResult> {
    let (connection_id, repo_full_name) = match (connection_id.filter(|c| !c.is_empty()), repo_full_name.filter(|r| !r.is_empty())) {
        (Some(c), Some(r)) => (c.to_string(), r.to_string()),
        _ => {
            let link = get_workspace_link(db, workspace_id)?.ok_or_else(|| format!("Workspace {workspace_id} is not linked to any remote Git repository."))?;
            (link.connection_id, link.repo_full_name)
        }
    };
    if !valid_repo_full_name(&repo_full_name) {
        return Err("That repository name is not valid.".into());
    }
    let row = find_connection(db, &connection_id)?.ok_or_else(|| format!("Remote connection {connection_id} was not found."))?;
    let (provider, credentials) = resolve(secrets, &row)?.ok_or_else(|| format!("Authentication token missing for connection {connection_id}."))?;

    let (prs, branches) = tokio::join!(provider.list_pull_requests(&credentials, &repo_full_name, "all"), provider.list_branches(&credentials, &repo_full_name));
    let prs = prs.unwrap_or_default();
    let branches = branches.unwrap_or_default();

    let now = now_ms();
    let mut synced_prs = 0u64;
    db.tx(|tx| {
        let project_id: String = tx
            .query_row("SELECT project_id FROM project_workspaces WHERE workspace_id = ?1", [workspace_id], |r| r.get(0))
            .optional()?
            .unwrap_or_else(|| "proj-default".into());
        for pr in &prs {
            let existing: Option<String> = tx
                .query_row("SELECT pr_id FROM git_pull_requests WHERE workspace_id = ?1 AND number = ?2 LIMIT 1", params![workspace_id, pr.number], |r| r.get(0))
                .optional()?;
            let pr_id = existing.unwrap_or_else(|| format!("pr-{}", uuid::Uuid::new_v4()));
            let draft = (pr.status == "draft") as i64;
            tx.execute(
                "INSERT INTO git_pull_requests (pr_id, project_id, workspace_id, number, title, description, source_branch, target_branch,
                   status, author_type, author_id, is_draft, task_id, run_id, created_at, updated_at, merged_at, closed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'user', ?10, ?11, NULL, NULL, ?12, ?13, ?14, ?15)
                 ON CONFLICT(pr_id) DO UPDATE SET title = excluded.title, description = excluded.description, status = excluded.status,
                   is_draft = excluded.is_draft, updated_at = ?16",
                params![
                    pr_id,
                    project_id,
                    workspace_id,
                    pr.number,
                    pr.title,
                    pr.description,
                    pr.source_branch,
                    pr.target_branch,
                    pr.status,
                    pr.author,
                    draft,
                    parse_ms(&pr.created_at, now),
                    parse_ms(&pr.updated_at, now),
                    (pr.status == "merged").then_some(now),
                    (pr.status == "closed").then_some(now),
                    now
                ],
            )?;
            synced_prs += 1;
        }
        Ok(())
    })
    .map_err(db_err)?;

    let mut synced_checks = 0u64;
    for branch in branches.iter().take(5).filter(|b| !b.commit_sha.is_empty()) {
        let checks = provider.list_checks(&credentials, &repo_full_name, &branch.commit_sha).await.unwrap_or_default();
        db.tx(|tx| {
            for check in &checks {
                tx.execute(
                    "INSERT INTO git_checks (check_id, workspace_id, commit_sha, pr_id, name, status, conclusion, details_url, duration_ms,
                       verification_evidence_id, created_at, completed_at)
                     VALUES (?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, NULL, NULL, ?8, ?9) ON CONFLICT DO NOTHING",
                    params![
                        format!("check-{}", uuid::Uuid::new_v4()),
                        workspace_id,
                        branch.commit_sha,
                        check.name,
                        check.status,
                        check.conclusion,
                        check.details_url,
                        check.started_at.as_deref().map(|s| parse_ms(s, now)).unwrap_or(now),
                        check.completed_at.as_deref().and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok()).map(|d| d.timestamp_millis())
                    ],
                )?;
                synced_checks += 1;
            }
            Ok(())
        })
        .map_err(db_err)?;
    }

    db.with(|c| c.execute("UPDATE git_remote_repo_links SET last_synced_at = ?1 WHERE workspace_id = ?2", params![now, workspace_id]))
        .map_err(db_err)?;

    Ok(SyncResult { connection_id, repo_full_name, synced_prs, synced_checks, synced_branches: branches.len() as u64, timestamp: now })
}

#[cfg(test)]
mod tests {
    use super::super::review::tests::seeded_db;
    use super::*;

    fn insert_connection(db: &Db, secrets: &SecretStore, id: &str, provider: &str) {
        let key = format!("git-token:{id}");
        secrets.set(&key, "ghp_secretvalue").unwrap();
        db.with(|c| {
            c.execute(
                "INSERT INTO git_remote_connections (connection_id, provider, name, auth_type, status, username, display_name, avatar_url,
                   instance_url, scopes, secret_key_ref, created_at, updated_at)
                 VALUES (?1, ?2, 'Work', 'pat', 'connected', 'octo', 'octo', NULL, '', '[\"repo\"]', ?3, 1, 1)",
                params![id, provider, key],
            )
        })
        .unwrap();
    }

    #[test]
    fn connections_never_expose_tokens_and_disconnect_cleans_up() {
        let (db, ws, _) = seeded_db();
        let secrets = SecretStore::ephemeral();
        insert_connection(&db, &secrets, "conn-1", "github");

        let list = list_connections(&db).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].scopes, vec!["repo".to_string()]);
        assert_eq!(list[0].instance_url, None, "empty instance url is omitted");
        let json = serde_json::to_string(&list).unwrap();
        assert!(!json.contains("ghp_") && !json.contains("git-token"), "{json}");

        let link = link_workspace(&db, &ws, "conn-1", "acme/api", "https://github.com/acme/api.git", None).unwrap();
        assert_eq!((link.default_branch.as_str(), link.last_synced_at), ("main", None));
        let relinked = link_workspace(&db, &ws, "conn-1", "acme/web", "https://github.com/acme/web.git", Some("dev")).unwrap();
        assert_eq!(get_workspace_link(&db, &ws).unwrap(), Some(relinked));
        assert!(link_workspace(&db, &ws, "conn-missing", "a/b", "u", None).is_err());

        assert!(disconnect(&db, &secrets, "conn-1").unwrap());
        assert!(!secrets.has("git-token:conn-1"));
        assert_eq!(get_workspace_link(&db, &ws).unwrap(), None);
        assert!(!disconnect(&db, &secrets, "conn-1").unwrap());
    }

    #[tokio::test]
    async fn missing_connections_and_tokens_fail_without_network() {
        let (db, ws, _) = seeded_db();
        let secrets = SecretStore::ephemeral();
        assert_eq!(test_connection(&db, &secrets, "nope").await.unwrap(), (false, Some("Connection not found".into())));

        insert_connection(&db, &secrets, "conn-2", "gitlab");
        secrets.delete("git-token:conn-2").unwrap();
        assert_eq!(test_connection(&db, &secrets, "conn-2").await.unwrap(), (false, Some("Credentials not found in secret store".into())));
        assert_eq!(discover_repositories(&db, &secrets, None, &DiscoveryOptions::default()).await.unwrap(), (vec![], 0));
        assert_eq!(get_repository(&db, &secrets, "conn-2", "g/p").await.unwrap_err(), "Credentials missing from secret store.");

        let unlinked = sync_metadata(&db, &secrets, &ws, None, None).await.unwrap_err();
        assert!(unlinked.contains("is not linked"), "{unlinked}");
        let missing = sync_metadata(&db, &secrets, &ws, Some("conn-x"), Some("a/b")).await.unwrap_err();
        assert!(missing.contains("was not found"), "{missing}");
    }

    #[test]
    fn validates_names_and_instance_urls() {
        assert!(valid_repo_full_name("acme/api"));
        assert!(valid_repo_full_name("group/sub/project.js"));
        for bad in ["acme", "acme/../user", "acme/api?x=1", "/acme/api", "acme/api#x", "a/%2e%2e"] {
            assert!(!valid_repo_full_name(bad), "{bad}");
        }
        assert!(valid_instance_url("https://ghe.corp.example"));
        assert!(!valid_instance_url("file:///etc/passwd"));
        assert!(!valid_instance_url("https://user:pw@ghe.corp"));
        assert!(!valid_instance_url("not a url"));
    }
}
