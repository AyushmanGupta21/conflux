//! Deployment lifecycle (port of `deployment/deploymentService.ts`): provider connections,
//! deployments, the production approval gate, rollbacks and the deployment audit trail.
//!
//! Tokens live only in the secret store under `deploy:token:<connectionId>`; the database keeps
//! the key reference and nothing token-bearing is ever returned.
//!
//! Production gate (TASK-DEPLOY-008): a production deployment is recorded as
//! `queued` / `pending` and nothing reaches the provider until
//! [`Service::approve_production_deployment`] atomically moves it from `pending` to `approved`
//! (a second decision is refused). Every lifecycle step is written to `deployment_audits`
//! (what `deployment:listAuditLogs` reads) and to the central tamper-evident audit log.

use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;
use serde_json::{json, Map, Value};

use super::adapters::{Credentials, DeployResult, ProviderKind};
use crate::db::{now_ms, Db};
use crate::domains::integrations::Transport;
use crate::services::audit::{self, Actor};
use crate::services::secrets::SecretStore;

pub type Result<T> = std::result::Result<T, String>;

fn db_err(e: rusqlite::Error) -> String {
    log::error!("deployment database error: {e}");
    "A local database operation failed.".into()
}

fn short_id() -> String {
    uuid::Uuid::new_v4().to_string()[..8].to_string()
}

/// Mirrors `deploymentConnectionSchema` (no secret reference).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentConnection {
    pub connection_id: String,
    pub workspace_id: String,
    pub provider: String,
    pub name: String,
    pub project_id_or_site_id: String,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Mirrors `deploymentRecordSchema` (optional fields are omitted, never `null`).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentRecord {
    pub deployment_id: String,
    pub connection_id: String,
    pub workspace_id: String,
    pub provider: String,
    pub name: String,
    pub environment: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub production_url: Option<String>,
    pub approval_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rollback_of_deployment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Mirrors `deploymentAuditLogSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentAuditLog {
    pub audit_id: String,
    pub deployment_id: String,
    pub workspace_id: String,
    pub actor: String,
    pub action: String,
    pub details_json: String,
    pub timestamp: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct TestOutcome {
    pub ok: bool,
    pub message: Option<String>,
}

pub struct ConnectParams {
    pub provider: ProviderKind,
    pub name: String,
    pub token: String,
    pub project_id_or_site_id: String,
}

pub struct CreateParams {
    pub connection_id: String,
    pub environment: String,
    pub branch: String,
    pub commit_sha: Option<String>,
}

struct ConnRow {
    connection: DeploymentConnection,
    secret_key_ref: String,
}

fn row_to_conn(r: &Row<'_>) -> rusqlite::Result<ConnRow> {
    Ok(ConnRow {
        connection: DeploymentConnection {
            connection_id: r.get("connection_id")?,
            workspace_id: r.get("workspace_id")?,
            provider: r.get("provider")?,
            name: r.get("name")?,
            project_id_or_site_id: r.get("project_id_or_site_id")?,
            status: r.get("status")?,
            created_at: r.get("created_at")?,
            updated_at: r.get("updated_at")?,
        },
        secret_key_ref: r.get("secret_key_ref")?,
    })
}

fn row_to_record(r: &Row<'_>) -> rusqlite::Result<DeploymentRecord> {
    Ok(DeploymentRecord {
        deployment_id: r.get("deployment_id")?,
        connection_id: r.get("connection_id")?,
        workspace_id: r.get("workspace_id")?,
        provider: r.get("provider")?,
        name: r.get("name")?,
        environment: r.get("environment")?,
        status: r.get("status")?,
        commit_sha: r.get("commit_sha")?,
        branch: r.get("branch")?,
        preview_url: r.get("preview_url")?,
        production_url: r.get("production_url")?,
        approval_status: r.get("approval_status")?,
        approved_by: r.get("approved_by")?,
        approved_at: r.get("approved_at")?,
        external_id: r.get("external_id")?,
        rollback_of_deployment_id: r.get("rollback_of_deployment_id")?,
        error_message: r.get("error_message")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

/// `JSON.stringify` of a details object: `None` values are dropped like `undefined`.
fn details(pairs: &[(&str, Option<Value>)]) -> Value {
    let mut map = Map::new();
    for (k, v) in pairs {
        if let Some(v) = v {
            map.insert((*k).to_string(), v.clone());
        }
    }
    Value::Object(map)
}

/// The service for one call: database, secret store, transport and the signed-in user (the
/// actor recorded in the central audit log).
pub struct Service<'a> {
    pub db: &'a Db,
    pub secrets: &'a SecretStore,
    pub transport: &'a dyn Transport,
    pub user_id: &'a str,
}

impl Service<'_> {
    fn find_connection(&self, workspace_id: Option<&str>, connection_id: &str) -> Result<Option<ConnRow>> {
        self.db
            .with(|c| {
                c.query_row(
                    "SELECT * FROM deployment_connections WHERE connection_id = ?1 AND (?2 IS NULL OR workspace_id = ?2)",
                    params![connection_id, workspace_id],
                    row_to_conn,
                )
                .optional()
            })
            .map_err(db_err)
    }

    fn find_record(&self, workspace_id: &str, deployment_id: &str) -> Result<Option<DeploymentRecord>> {
        self.db
            .with(|c| {
                c.query_row(
                    "SELECT * FROM deployment_records WHERE workspace_id = ?1 AND deployment_id = ?2",
                    params![workspace_id, deployment_id],
                    row_to_record,
                )
                .optional()
            })
            .map_err(db_err)
    }

    /// `deployment_audits` row (TASK-DEPLOY-009) plus the central hash-chained audit event.
    fn record_audit(&self, workspace_id: &str, deployment_id: &str, actor: &str, action: &str, details: Value, central_actor: Actor, status: &str) -> Result<()> {
        let audit_id = format!("audit-{}-{}", now_ms(), short_id());
        self.db
            .with(|c| {
                c.execute(
                    "INSERT INTO deployment_audits (audit_id, deployment_id, workspace_id, actor, action, details_json, timestamp)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![audit_id, deployment_id, workspace_id, actor, action, details.to_string(), now_ms()],
                )
            })
            .map_err(db_err)?;
        audit::record_quiet(
            self.db,
            audit::Record {
                workspace_id,
                category: "deployment",
                action: &format!("deployment.{action}"),
                actor: central_actor,
                status,
                resource_id: Some(deployment_id),
                resource_type: Some("deployment"),
                metadata: details,
            },
        );
        Ok(())
    }

    fn user(&self) -> Actor {
        Actor::user(self.user_id)
    }

    fn credentials(&self, conn: &ConnRow, missing: &str) -> Result<(ProviderKind, Credentials)> {
        let provider = ProviderKind::parse(&conn.connection.provider)
            .ok_or_else(|| format!("Unsupported deployment provider: \"{}\"", conn.connection.provider))?;
        let token = self.secrets.get(&conn.secret_key_ref).ok_or_else(|| missing.to_string())?;
        Ok((provider, Credentials { token, project_id_or_site_id: conn.connection.project_id_or_site_id.clone() }))
    }

    pub fn list_connections(&self, workspace_id: &str) -> Result<Vec<DeploymentConnection>> {
        self.db
            .with(|c| {
                let mut stmt = c.prepare("SELECT * FROM deployment_connections WHERE workspace_id = ?1 ORDER BY created_at DESC, rowid DESC")?;
                let rows = stmt.query_map([workspace_id], |r| row_to_conn(r).map(|row| row.connection))?.collect();
                rows
            })
            .map_err(db_err)
    }

    /// Stores the token in the secret store and records the connection (without the token).
    pub fn connect_account(&self, workspace_id: &str, p: ConnectParams) -> Result<DeploymentConnection> {
        let now = now_ms();
        let connection_id = format!("deploy-conn-{now}-{}", short_id());
        let secret_key_ref = format!("deploy:token:{connection_id}");
        self.secrets.set(&secret_key_ref, p.token.trim()).map_err(|e| {
            log::error!("storing the deployment token failed: {e}");
            "The token could not be stored securely.".to_string()
        })?;
        let connection = DeploymentConnection {
            connection_id: connection_id.clone(),
            workspace_id: workspace_id.into(),
            provider: p.provider.as_str().into(),
            name: p.name.trim().into(),
            project_id_or_site_id: p.project_id_or_site_id.trim().into(),
            status: "connected".into(),
            created_at: now,
            updated_at: now,
        };
        let inserted = self.db.with(|c| {
            c.execute(
                "INSERT INTO deployment_connections (connection_id, workspace_id, provider, name, project_id_or_site_id, secret_key_ref, status, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'connected', ?7, ?7)",
                params![connection_id, workspace_id, connection.provider, connection.name, connection.project_id_or_site_id, secret_key_ref, now],
            )
        });
        if let Err(e) = inserted {
            let _ = self.secrets.delete(&secret_key_ref);
            return Err(db_err(e));
        }
        Ok(connection)
    }

    /// Removes the token, the connection and its deployments + audit rows.
    pub fn disconnect_account(&self, workspace_id: &str, connection_id: &str) -> Result<bool> {
        let Some(existing) = self.find_connection(Some(workspace_id), connection_id)? else { return Ok(false) };
        if let Err(e) = self.secrets.delete(&existing.secret_key_ref) {
            log::warn!("deleting the deployment token failed: {e}");
        }
        self.db
            .tx(|tx| {
                tx.execute(
                    "DELETE FROM deployment_audits WHERE deployment_id IN (SELECT deployment_id FROM deployment_records WHERE connection_id = ?1)",
                    [connection_id],
                )?;
                tx.execute("DELETE FROM deployment_records WHERE connection_id = ?1", [connection_id])?;
                tx.execute("DELETE FROM deployment_connections WHERE workspace_id = ?1 AND connection_id = ?2", [workspace_id, connection_id])
            })
            .map_err(db_err)?;
        Ok(true)
    }

    pub async fn test_connection(&self, workspace_id: &str, connection_id: &str) -> Result<TestOutcome> {
        let Some(conn) = self.find_connection(Some(workspace_id), connection_id)? else {
            return Ok(TestOutcome { ok: false, message: Some(format!("Deployment connection not found: {connection_id}")) });
        };
        if self.secrets.get(&conn.secret_key_ref).is_none() {
            return Ok(TestOutcome { ok: false, message: Some("Authentication credentials not found in secret store".into()) });
        }
        let (provider, credentials) = self.credentials(&conn, "Authentication credentials not found in secret store")?;
        let result = provider.test_connection(self.transport, &credentials).await;
        let status = if result.ok { "connected" } else { "error" };
        self.db
            .with(|c| c.execute("UPDATE deployment_connections SET status = ?1, updated_at = ?2 WHERE connection_id = ?3", params![status, now_ms(), connection_id]))
            .map_err(db_err)?;
        Ok(TestOutcome { ok: result.ok, message: result.message })
    }

    pub fn list_deployments(&self, workspace_id: &str, environment: Option<&str>, limit: Option<i64>) -> Result<Vec<DeploymentRecord>> {
        self.db
            .with(|c| {
                let mut stmt = c.prepare(
                    "SELECT * FROM deployment_records WHERE workspace_id = ?1 AND (?2 IS NULL OR environment = ?2)
                     ORDER BY created_at DESC, rowid DESC LIMIT ?3",
                )?;
                let rows = stmt.query_map(params![workspace_id, environment, limit.unwrap_or(-1)], row_to_record)?.collect();
                rows
            })
            .map_err(db_err)
    }

    pub fn get_deployment(&self, workspace_id: &str, deployment_id: &str) -> Result<DeploymentRecord> {
        self.find_record(workspace_id, deployment_id)?.ok_or_else(|| format!("Deployment record not found: {deployment_id}"))
    }

    fn apply_result(&self, deployment_id: &str, r: &DeployResult) -> Result<()> {
        self.db
            .with(|c| {
                c.execute(
                    "UPDATE deployment_records SET external_id = ?1, status = ?2, preview_url = ?3, production_url = ?4, error_message = ?5, updated_at = ?6
                     WHERE deployment_id = ?7",
                    params![r.external_id, r.status, r.preview_url, r.production_url, r.error_message, now_ms(), deployment_id],
                )
            })
            .map_err(db_err)?;
        Ok(())
    }

    /// Records the deployment. Production stops at the approval gate (`requiresApproval`);
    /// preview and staging deploy immediately (TASK-DEPLOY-007).
    pub async fn create_deployment(&self, workspace_id: &str, p: CreateParams) -> Result<(DeploymentRecord, bool)> {
        let conn = self
            .find_connection(Some(workspace_id), &p.connection_id)?
            .ok_or_else(|| format!("Deployment connection not found: {}", p.connection_id))?;
        let now = now_ms();
        let deployment_id = format!("deploy-rec-{now}-{}", short_id());
        let is_production = p.environment == "production";
        let (initial_status, approval_status) = if is_production { ("queued", "pending") } else { ("building", "not_required") };
        self.db
            .with(|c| {
                c.execute(
                    "INSERT INTO deployment_records (deployment_id, connection_id, workspace_id, provider, name, environment, status, branch, commit_sha,
                       approval_status, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)",
                    params![
                        deployment_id,
                        p.connection_id,
                        workspace_id,
                        conn.connection.provider,
                        format!("{} [{}]", conn.connection.name, p.environment),
                        p.environment,
                        initial_status,
                        p.branch,
                        p.commit_sha,
                        approval_status,
                        now
                    ],
                )
            })
            .map_err(db_err)?;

        self.record_audit(
            workspace_id,
            &deployment_id,
            "user",
            "requested",
            details(&[
                ("environment", Some(json!(p.environment))),
                ("branch", Some(json!(p.branch))),
                ("commitSha", p.commit_sha.as_ref().map(|s| json!(s))),
                ("requiresApproval", Some(json!(is_production))),
            ]),
            self.user(),
            "success",
        )?;

        if is_production {
            return Ok((self.get_deployment(workspace_id, &deployment_id)?, true));
        }

        let (provider, credentials) = self.credentials(&conn, "Missing authentication credentials for deployment")?;
        let result = provider.trigger_deploy(self.transport, &credentials, &p.environment, &p.branch, p.commit_sha.as_deref()).await;
        self.apply_result(&deployment_id, &result)?;
        self.record_audit(
            workspace_id,
            &deployment_id,
            "system",
            "deployed",
            details(&[
                ("status", Some(json!(result.status))),
                ("previewUrl", result.preview_url.as_ref().map(|s| json!(s))),
                ("externalId", result.external_id.as_ref().map(|s| json!(s))),
            ]),
            Actor::system(),
            if result.status == "error" { "failure" } else { "success" },
        )?;
        Ok((self.get_deployment(workspace_id, &deployment_id)?, false))
    }

    /// TASK-DEPLOY-008: the human decision on a pending production deployment. Approval is the
    /// only path by which a production deployment reaches the provider.
    pub async fn approve_production_deployment(&self, workspace_id: &str, deployment_id: &str, decision: &str, approver: &str, notes: Option<&str>) -> Result<DeploymentRecord> {
        let existing = self.get_deployment(workspace_id, deployment_id)?;
        if existing.environment != "production" {
            return Err("Deployment is not a production environment deployment".into());
        }
        if existing.approval_status != "pending" {
            return Err(format!("Deployment is not awaiting approval (current: {})", existing.approval_status));
        }
        let now = now_ms();
        let notes = notes.unwrap_or("");
        let decider = Actor { kind: "user".into(), id: self.user_id.into(), name: Some(approver.into()) };

        // Atomic pending → decided transition: a concurrent second decision changes no row.
        let claim = |sql: &str, error_message: Option<&str>| -> Result<()> {
            let changed = self
                .db
                .with(|c| c.execute(sql, params![approver, now, error_message, deployment_id, workspace_id]))
                .map_err(db_err)?;
            if changed == 0 {
                let current = self.get_deployment(workspace_id, deployment_id)?.approval_status;
                return Err(format!("Deployment is not awaiting approval (current: {current})"));
            }
            Ok(())
        };

        if decision == "rejected" {
            let message = if notes.is_empty() { "Production deployment rejected by reviewer" } else { notes };
            claim(
                "UPDATE deployment_records SET approval_status = 'rejected', status = 'cancelled', approved_by = ?1, approved_at = ?2,
                   error_message = ?3, updated_at = ?2
                 WHERE deployment_id = ?4 AND workspace_id = ?5 AND approval_status = 'pending'",
                Some(message),
            )?;
            self.record_audit(workspace_id, deployment_id, approver, "rejected", json!({ "notes": notes }), decider, "success")?;
            return self.get_deployment(workspace_id, deployment_id);
        }

        claim(
            "UPDATE deployment_records SET approval_status = 'approved', status = 'building', approved_by = ?1, approved_at = ?2,
               error_message = COALESCE(?3, error_message), updated_at = ?2
             WHERE deployment_id = ?4 AND workspace_id = ?5 AND approval_status = 'pending'",
            None,
        )?;
        self.record_audit(workspace_id, deployment_id, approver, "approved", json!({ "notes": notes }), decider, "success")?;

        let conn = self
            .find_connection(None, &existing.connection_id)?
            .ok_or_else(|| format!("Connection not found for deployment: {}", existing.connection_id))?;
        let (provider, credentials) = self.credentials(&conn, "Missing deployment credentials")?;
        let branch = existing.branch.clone().filter(|b| !b.is_empty()).unwrap_or_else(|| "main".into());
        let result = provider.trigger_deploy(self.transport, &credentials, "production", &branch, existing.commit_sha.as_deref()).await;
        self.apply_result(deployment_id, &result)?;
        self.record_audit(
            workspace_id,
            deployment_id,
            "system",
            "deployed",
            details(&[
                ("status", Some(json!(result.status))),
                ("productionUrl", result.production_url.as_ref().map(|s| json!(s))),
                ("approver", Some(json!(approver))),
            ]),
            Actor::system(),
            if result.status == "error" { "failure" } else { "success" },
        )?;
        self.get_deployment(workspace_id, deployment_id)
    }

    /// Rolls the environment back to `deployment_id`'s provider deployment and records a new
    /// deployment pointing at it (TASK-DEPLOY-009). Always audited.
    pub async fn rollback(&self, workspace_id: &str, deployment_id: &str) -> Result<DeploymentRecord> {
        let existing = self.get_deployment(workspace_id, deployment_id)?;
        let Some(target) = existing.external_id.clone().filter(|e| !e.is_empty()) else {
            return Err("Cannot rollback deployment without external ID".into());
        };
        let conn = self
            .find_connection(None, &existing.connection_id)?
            .ok_or_else(|| format!("Connection not found for deployment: {}", existing.connection_id))?;
        let (provider, credentials) = self.credentials(&conn, "Missing deployment credentials")?;
        let result = provider.rollback(self.transport, &credentials, &target).await;

        let now = now_ms();
        let rollback_id = format!("deploy-rollback-{now}-{}", short_id());
        self.db
            .with(|c| {
                c.execute(
                    "INSERT INTO deployment_records (deployment_id, connection_id, workspace_id, provider, name, environment, status, branch, commit_sha,
                       preview_url, production_url, approval_status, rollback_of_deployment_id, external_id, error_message, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'not_required', ?12, ?13, ?14, ?15, ?15)",
                    params![
                        rollback_id,
                        existing.connection_id,
                        workspace_id,
                        existing.provider,
                        format!("{} (Rollback)", existing.name),
                        existing.environment,
                        result.status,
                        existing.branch,
                        existing.commit_sha,
                        result.preview_url,
                        result.production_url,
                        deployment_id,
                        result.external_id,
                        result.error_message,
                        now
                    ],
                )
            })
            .map_err(db_err)?;
        self.record_audit(
            workspace_id,
            &rollback_id,
            "user",
            "rollback",
            json!({ "rollbackOfDeploymentId": deployment_id, "targetExternalId": target }),
            self.user(),
            if result.status == "error" { "failure" } else { "success" },
        )?;
        self.get_deployment(workspace_id, &rollback_id)
    }

    pub fn list_audit_logs(&self, workspace_id: &str, deployment_id: Option<&str>, limit: Option<i64>) -> Result<Vec<DeploymentAuditLog>> {
        let deployment_id = deployment_id.filter(|d| !d.is_empty());
        self.db
            .with(|c| {
                let mut stmt = c.prepare(
                    "SELECT * FROM deployment_audits WHERE workspace_id = ?1 AND (?2 IS NULL OR deployment_id = ?2)
                     ORDER BY timestamp DESC, rowid DESC LIMIT ?3",
                )?;
                let rows = stmt
                    .query_map(params![workspace_id, deployment_id, limit.unwrap_or(-1)], |r| {
                        Ok(DeploymentAuditLog {
                            audit_id: r.get("audit_id")?,
                            deployment_id: r.get("deployment_id")?,
                            workspace_id: r.get("workspace_id")?,
                            actor: r.get("actor")?,
                            action: r.get("action")?,
                            details_json: r.get("details_json")?,
                            timestamp: r.get("timestamp")?,
                        })
                    })?
                    .collect();
                rows
            })
            .map_err(db_err)
    }
}
