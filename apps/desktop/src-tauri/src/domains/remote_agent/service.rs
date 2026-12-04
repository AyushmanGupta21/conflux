//! Remote agent runners (port of `remote/**`, TASK-REMOTE-AGENT-001..008): runner identity and
//! registry, capability leases, heartbeats, run dispatch, result reconciliation, the stale
//! runner reaper and the runner isolation guard.
//!
//! SQLite (`remote_runners`, `remote_capability_leases`, `remote_execution_results`) is the
//! source of truth. Secrets:
//! - runner tokens (`conflux_rr_…`) are returned once by [`register_runner`]; only their SHA-256
//!   is stored (as in the TS),
//! - lease tokens (`conflux_lease_…`) are returned once by [`grant_lease`] / [`dispatch_run`];
//!   unlike the TS (plaintext column) only `sha256:<hex>` is stored and listings return
//!   [`REDACTED_TOKEN`]. Legacy plaintext rows are hashed by [`migrate_plaintext_lease_tokens`].
//!
//! Every token comparison is constant-time. Tokens are never logged.

use std::path::{Component, Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::db::{now_ms, Db};
use crate::domains::checks::parse_string_list;
use crate::services::ssrf;

pub const REDACTED_TOKEN: &str = "[redacted]";
pub const DEFAULT_LEASE_SECONDS: i64 = 300;
pub const HEARTBEAT_TIMEOUT_MS: i64 = 30_000;
pub const LEASE_HEARTBEAT_EXTENSION_SECONDS: i64 = 60;
pub const LEASE_MAX_TOTAL_MS: i64 = 3_600_000;

// ------------------------------------------------------------------ crypto helpers

pub fn sha256_hex(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}

/// Constant-time byte comparison (length is not secret).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn random_hex(bytes: usize) -> String {
    let mut out = Vec::with_capacity(bytes);
    while out.len() < bytes {
        out.extend_from_slice(&rand::random::<[u8; 8]>());
    }
    out.truncate(bytes);
    hex::encode(out)
}

/// `RemoteRunnerIdentity` (TASK-REMOTE-AGENT-001).
pub mod identity {
    use super::*;

    pub fn generate_runner_token() -> String {
        format!("conflux_rr_{}", random_hex(24))
    }

    pub fn hash_token(token: &str) -> String {
        sha256_hex(token)
    }

    pub fn verify_token(token: &str, stored_hash: &str) -> bool {
        if token.is_empty() || stored_hash.is_empty() {
            return false;
        }
        match (hex::decode(hash_token(token)), hex::decode(stored_hash)) {
            (Ok(a), Ok(b)) => constant_time_eq(&a, &b),
            _ => false,
        }
    }

    pub fn sign_payload(payload: &str, token: &str) -> String {
        crate::domains::ecosystem::service::hmac_hex(token.as_bytes(), payload.as_bytes())
    }

    pub fn verify_signature(payload: &str, signature: &str, token: &str) -> bool {
        match (hex::decode(signature), hex::decode(sign_payload(payload, token))) {
            (Ok(a), Ok(b)) => constant_time_eq(&a, &b),
            _ => false,
        }
    }

    pub fn format_identity(id: &str, name: &str, tags: &[String]) -> String {
        let tags = if tags.is_empty() { String::new() } else { format!(" [{}]", tags.join(", ")) };
        format!("remote-runner:{id} ({name}){tags}")
    }
}

fn lease_token_hash(token: &str) -> String {
    format!("sha256:{}", sha256_hex(token))
}

/// Compares a presented lease token with the stored column (hashed, or legacy plaintext).
fn lease_token_matches(presented: &str, stored: &str) -> bool {
    let expected = if stored.starts_with("sha256:") { stored.to_string() } else { lease_token_hash(stored) };
    constant_time_eq(lease_token_hash(presented).as_bytes(), expected.as_bytes())
}

// ------------------------------------------------------------------ types

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunnerEnvironment {
    pub os: String,
    pub arch: String,
    pub cpu_count: i64,
    pub total_memory_mb: i64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub runner_version: Option<String>,
}

impl Default for RunnerEnvironment {
    fn default() -> Self {
        Self { os: "linux".into(), arch: "x64".into(), cpu_count: 4, total_memory_mb: 8192, runner_version: None }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Runner {
    pub id: String,
    pub name: String,
    pub status: String,
    pub tags: Vec<String>,
    pub capabilities: Vec<String>,
    pub environment: RunnerEnvironment,
    pub current_run_id: Option<String>,
    pub last_heartbeat_at: i64,
    pub registered_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub id: String,
    pub runner_id: String,
    pub run_id: String,
    /// The plaintext token only right after creation; [`REDACTED_TOKEN`] otherwise.
    pub token: String,
    pub allowed_capabilities: Vec<String>,
    pub status: String,
    pub issued_at: i64,
    pub expires_at: i64,
    pub revoked_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub id: String,
    pub run_id: String,
    pub runner_id: String,
    pub lease_id: String,
    pub status: String,
    pub output_summary: String,
    pub artifacts: Vec<Value>,
    pub tool_calls_count: i64,
    pub duration_ms: i64,
    pub reconciled_at: i64,
}

pub type Result<T> = std::result::Result<T, String>;

fn db_err(e: rusqlite::Error) -> String {
    log::error!("remote agent database error: {e}");
    "A local database operation failed.".to_string()
}

fn runner_not_found(id: &str) -> String {
    format!("Remote Runner '{id}' not found.")
}

// ------------------------------------------------------------------ runner registry

fn row_to_runner(r: &Row<'_>) -> rusqlite::Result<Runner> {
    let env_json: String = r.get("environment_json")?;
    Ok(Runner {
        id: r.get("id")?,
        name: r.get("name")?,
        status: r.get("status")?,
        tags: parse_string_list(&r.get::<_, String>("tags_json")?),
        capabilities: parse_string_list(&r.get::<_, String>("capabilities_json")?),
        environment: serde_json::from_str(&env_json).unwrap_or_default(),
        current_run_id: r.get("current_run_id")?,
        last_heartbeat_at: r.get("last_heartbeat_at")?,
        registered_at: r.get("registered_at")?,
        updated_at: r.get("updated_at")?,
    })
}

pub struct RegisterRunner {
    pub name: String,
    pub tags: Option<Vec<String>>,
    pub capabilities: Option<Vec<String>>,
    pub environment: Option<RunnerEnvironment>,
}

/// Registers a runner; the returned token is shown once and only its hash is stored.
pub fn register_runner(db: &Db, input: RegisterRunner) -> Result<(Runner, String)> {
    let id = uuid::Uuid::new_v4().to_string();
    let token = identity::generate_runner_token();
    let now = now_ms();
    let runner = Runner {
        id,
        name: input.name,
        status: "online".into(),
        tags: input.tags.unwrap_or_default(),
        capabilities: input.capabilities.unwrap_or_else(|| vec!["mcp:invoke".into(), "files:read".into(), "terminal:exec".into()]),
        environment: input.environment.unwrap_or_default(),
        current_run_id: None,
        last_heartbeat_at: now,
        registered_at: now,
        updated_at: now,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO remote_runners (id, name, token_hash, status, tags_json, capabilities_json, environment_json, current_run_id,
               last_heartbeat_at, registered_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, ?9, ?10)",
            params![
                runner.id,
                runner.name,
                identity::hash_token(&token),
                runner.status,
                serde_json::to_string(&runner.tags).unwrap_or_default(),
                serde_json::to_string(&runner.capabilities).unwrap_or_default(),
                serde_json::to_string(&runner.environment).unwrap_or_default(),
                runner.last_heartbeat_at,
                runner.registered_at,
                runner.updated_at
            ],
        )
    })
    .map_err(db_err)?;
    log::info!("remote runner registered: {}", identity::format_identity(&runner.id, &runner.name, &runner.tags));
    Ok((runner, token))
}

pub fn get_runner(db: &Db, runner_id: &str) -> Result<Option<Runner>> {
    db.with(|c| c.query_row("SELECT * FROM remote_runners WHERE id = ?1", [runner_id], row_to_runner).optional()).map_err(db_err)
}

fn runner_token_hash(db: &Db, runner_id: &str) -> Result<Option<String>> {
    db.with(|c| c.query_row("SELECT token_hash FROM remote_runners WHERE id = ?1", [runner_id], |r| r.get(0)).optional()).map_err(db_err)
}

/// `listRunners` (registration order); `tags` must all be present.
pub fn list_runners(db: &Db, status: Option<&str>, tags: Option<&[String]>) -> Result<Vec<Runner>> {
    let all = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM remote_runners ORDER BY registered_at ASC, rowid ASC")?;
            let rows = stmt.query_map([], row_to_runner)?.collect::<rusqlite::Result<Vec<_>>>();
            rows
        })
        .map_err(db_err)?;
    Ok(all
        .into_iter()
        .filter(|r| status.is_none_or(|s| r.status == s))
        .filter(|r| tags.is_none_or(|t| t.iter().all(|tag| r.tags.contains(tag))))
        .collect())
}

/// `updateRunnerStatus`: `current_run_id` is left alone when `None`.
pub fn update_runner_status(db: &Db, runner_id: &str, status: &str, current_run_id: Option<Option<&str>>) -> Result<Runner> {
    let now = now_ms();
    let changed = db
        .with(|c| match current_run_id {
            Some(run) => c.execute(
                "UPDATE remote_runners SET status = ?2, current_run_id = ?3, updated_at = ?4 WHERE id = ?1",
                params![runner_id, status, run, now],
            ),
            None => c.execute("UPDATE remote_runners SET status = ?2, updated_at = ?3 WHERE id = ?1", params![runner_id, status, now]),
        })
        .map_err(db_err)?;
    if changed == 0 {
        return Err(runner_not_found(runner_id));
    }
    get_runner(db, runner_id)?.ok_or_else(|| runner_not_found(runner_id))
}

fn update_heartbeat(db: &Db, runner_id: &str) -> Result<Runner> {
    let now = now_ms();
    db.with(|c| {
        c.execute(
            "UPDATE remote_runners SET last_heartbeat_at = ?2, updated_at = ?2,
               status = CASE WHEN status = 'offline' THEN 'online' ELSE status END WHERE id = ?1",
            params![runner_id, now],
        )
    })
    .map_err(db_err)?;
    get_runner(db, runner_id)?.ok_or_else(|| runner_not_found(runner_id))
}

pub fn drain_runner(db: &Db, runner_id: &str) -> Result<Runner> {
    update_runner_status(db, runner_id, "draining", None)
}

/// `unregisterRunner` (always true, like the TS). Active leases of the runner are revoked so a
/// removed runner cannot keep acting on them.
pub fn unregister_runner(db: &Db, runner_id: &str) -> Result<bool> {
    revoke_leases_for_runner(db, runner_id)?;
    db.with(|c| c.execute("DELETE FROM remote_runners WHERE id = ?1", [runner_id])).map_err(db_err)?;
    Ok(true)
}

// ------------------------------------------------------------------ capability leases

fn row_to_lease(r: &Row<'_>) -> rusqlite::Result<Lease> {
    Ok(Lease {
        id: r.get("id")?,
        runner_id: r.get("runner_id")?,
        run_id: r.get("run_id")?,
        token: REDACTED_TOKEN.into(),
        allowed_capabilities: parse_string_list(&r.get::<_, String>("allowed_capabilities_json")?),
        status: r.get("status")?,
        issued_at: r.get("issued_at")?,
        expires_at: r.get("expires_at")?,
        revoked_at: r.get("revoked_at")?,
    })
}

pub struct GrantLease {
    pub runner_id: String,
    pub run_id: String,
    pub capabilities: Vec<String>,
    pub duration_seconds: Option<i64>,
}

/// Grants a lease; the returned lease carries the plaintext token (shown once).
pub fn grant_lease(db: &Db, input: GrantLease) -> Result<Lease> {
    let now = now_ms();
    let token = format!("conflux_lease_{}", random_hex(24));
    let lease = Lease {
        id: format!("lease-{}", uuid::Uuid::new_v4()),
        runner_id: input.runner_id,
        run_id: input.run_id,
        token: token.clone(),
        allowed_capabilities: input.capabilities,
        status: "active".into(),
        issued_at: now,
        expires_at: now.saturating_add(input.duration_seconds.unwrap_or(DEFAULT_LEASE_SECONDS).saturating_mul(1000)),
        revoked_at: None,
    };
    db.with(|c| {
        c.execute(
            "INSERT INTO remote_capability_leases (id, runner_id, run_id, token, allowed_capabilities_json, status, issued_at, expires_at, revoked_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'active', ?6, ?7, NULL)",
            params![
                lease.id,
                lease.runner_id,
                lease.run_id,
                lease_token_hash(&token),
                serde_json::to_string(&lease.allowed_capabilities).unwrap_or_default(),
                lease.issued_at,
                lease.expires_at
            ],
        )
    })
    .map_err(db_err)?;
    Ok(lease)
}

fn lease_with_stored_token(c: &Connection, lease_id: &str) -> rusqlite::Result<Option<(Lease, String)>> {
    c.query_row("SELECT * FROM remote_capability_leases WHERE id = ?1", [lease_id], |r| Ok((row_to_lease(r)?, r.get::<_, String>("token")?)))
        .optional()
}

pub fn get_lease(db: &Db, lease_id: &str) -> Result<Option<Lease>> {
    Ok(db.with(|c| lease_with_stored_token(c, lease_id)).map_err(db_err)?.map(|(l, _)| l))
}

/// The run's active, unexpired lease.
fn active_lease_by_run(db: &Db, run_id: &str) -> Result<Option<(Lease, String)>> {
    let now = now_ms();
    db.with(|c| {
        c.query_row(
            "SELECT * FROM remote_capability_leases WHERE run_id = ?1 AND status = 'active' AND expires_at >= ?2
             ORDER BY issued_at DESC LIMIT 1",
            params![run_id, now],
            |r| Ok((row_to_lease(r)?, r.get::<_, String>("token")?)),
        )
        .optional()
    })
    .map_err(db_err)
}

fn set_lease_status(db: &Db, lease_id: &str, status: &str) -> Result<()> {
    db.with(|c| c.execute("UPDATE remote_capability_leases SET status = ?2 WHERE id = ?1", params![lease_id, status])).map_err(db_err)?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Validation {
    pub valid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl Validation {
    fn no(reason: impl Into<String>) -> Self {
        Self { valid: false, reason: Some(reason.into()) }
    }
}

/// `validateLease`: status, expiry, constant-time token check, then capability scope.
pub fn validate_lease(db: &Db, lease_id: &str, token: &str, required_capability: &str) -> Result<Validation> {
    let Some((lease, stored)) = db.with(|c| lease_with_stored_token(c, lease_id)).map_err(db_err)? else {
        return Ok(Validation::no(format!("Lease '{lease_id}' not found.")));
    };
    match lease.status.as_str() {
        "revoked" => return Ok(Validation::no("Capability lease was revoked by control plane.")),
        "consumed" => return Ok(Validation::no("Capability lease has already been consumed (replay defense).")),
        _ => {}
    }
    if now_ms() > lease.expires_at || lease.status == "expired" {
        set_lease_status(db, lease_id, "expired")?;
        return Ok(Validation::no("Capability lease has expired."));
    }
    if !lease_token_matches(token, &stored) {
        return Ok(Validation::no("Invalid capability lease token."));
    }
    if !lease.allowed_capabilities.iter().any(|c| c == required_capability || c == "*") {
        return Ok(Validation::no(format!("Capability '{required_capability}' is not granted by lease '{lease_id}'.")));
    }
    Ok(Validation { valid: true, reason: None })
}

/// `extendLease`: `+add_seconds`, capped at `issued_at + max_total_ms`.
pub fn extend_lease(db: &Db, lease_id: &str, add_seconds: i64, max_total_ms: i64) -> Result<Lease> {
    let lease = get_lease(db, lease_id)?.filter(|l| l.status == "active").ok_or_else(|| format!("Capability Lease '{lease_id}' has expired or is invalid."))?;
    let expires_at = (lease.expires_at + add_seconds * 1000).min(lease.issued_at + max_total_ms);
    db.with(|c| c.execute("UPDATE remote_capability_leases SET expires_at = ?2 WHERE id = ?1", params![lease_id, expires_at])).map_err(db_err)?;
    Ok(Lease { expires_at, ..lease })
}

pub fn consume_lease(db: &Db, lease_id: &str) -> Result<bool> {
    if get_lease(db, lease_id)?.is_none() {
        return Ok(false);
    }
    set_lease_status(db, lease_id, "consumed")?;
    Ok(true)
}

pub fn revoke_lease(db: &Db, lease_id: &str, reason: Option<&str>) -> Result<bool> {
    let changed = db
        .with(|c| c.execute("UPDATE remote_capability_leases SET status = 'revoked', revoked_at = ?2 WHERE id = ?1", params![lease_id, now_ms()]))
        .map_err(db_err)?;
    if changed > 0 {
        log::info!("capability lease {lease_id} revoked: {}", reason.unwrap_or("administrative revocation"));
    }
    Ok(changed > 0)
}

pub fn revoke_leases_for_runner(db: &Db, runner_id: &str) -> Result<usize> {
    db.with(|c| {
        c.execute(
            "UPDATE remote_capability_leases SET status = 'revoked', revoked_at = ?2 WHERE runner_id = ?1 AND status = 'active'",
            params![runner_id, now_ms()],
        )
    })
    .map_err(db_err)
}

/// Listings never carry tokens.
pub fn list_leases(db: &Db, runner_id: Option<&str>, run_id: Option<&str>) -> Result<Vec<Lease>> {
    let all = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM remote_capability_leases ORDER BY issued_at ASC, rowid ASC")?;
            let rows = stmt.query_map([], row_to_lease)?.collect::<rusqlite::Result<Vec<_>>>();
            rows
        })
        .map_err(db_err)?;
    Ok(all.into_iter().filter(|l| runner_id.is_none_or(|r| l.runner_id == r)).filter(|l| run_id.is_none_or(|r| l.run_id == r)).collect())
}

/// Hashes lease tokens that the Electron app stored in plaintext.
pub fn migrate_plaintext_lease_tokens(db: &Db) -> Result<usize> {
    db.tx(|tx| {
        let legacy: Vec<(String, String)> = {
            let mut stmt = tx.prepare("SELECT id, token FROM remote_capability_leases WHERE token NOT LIKE 'sha256:%'")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            rows
        };
        for (id, token) in &legacy {
            tx.execute("UPDATE remote_capability_leases SET token = ?2 WHERE id = ?1", params![id, lease_token_hash(token)])?;
        }
        Ok(legacy.len())
    })
    .map_err(db_err)
}

// ------------------------------------------------------------------ heartbeat

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatResult {
    pub success: bool,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_lease_expires_at: Option<i64>,
}

/// `processHeartbeat`: authenticates the runner, refreshes it and extends its active lease.
/// Only leases issued to this runner are extended (the TS extended any run's lease).
pub fn process_heartbeat(db: &Db, runner_id: &str, token: &str, current_run_id: Option<&str>) -> Result<HeartbeatResult> {
    let runner = get_runner(db, runner_id)?.ok_or_else(|| runner_not_found(runner_id))?;
    let hash = runner_token_hash(db, runner_id)?;
    if !hash.is_some_and(|h| identity::verify_token(token, &h)) {
        log::warn!("remote runner heartbeat rejected: invalid token for {runner_id}");
        return Err(format!("Invalid authentication token for runner '{runner_id}'."));
    }
    let updated = update_heartbeat(db, runner_id)?;
    let mut active_lease_expires_at = None;
    if let Some(run_id) = current_run_id.map(str::to_string).or(runner.current_run_id) {
        if let Some((lease, _)) = active_lease_by_run(db, &run_id)? {
            if lease.runner_id == runner_id {
                active_lease_expires_at = Some(extend_lease(db, &lease.id, LEASE_HEARTBEAT_EXTENSION_SECONDS, LEASE_MAX_TOTAL_MS)?.expires_at);
            }
        }
    }
    Ok(HeartbeatResult { success: true, status: updated.status, active_lease_expires_at })
}

// ------------------------------------------------------------------ dispatch

pub struct AssignRun {
    pub run_id: String,
    pub required_capabilities: Vec<String>,
    pub required_tags: Option<Vec<String>>,
    pub lease_duration_seconds: Option<i64>,
}

/// `dispatchRun`: first online, idle runner with the capabilities and tags → busy + lease.
pub fn dispatch_run(db: &Db, input: AssignRun) -> Result<(Runner, Lease)> {
    let available: Vec<Runner> = list_runners(db, None, None)?.into_iter().filter(|r| r.status == "online" && r.current_run_id.is_none()).collect();
    if available.is_empty() {
        return Err("No remote runners are currently online and available.".into());
    }
    let capable: Vec<Runner> = available
        .into_iter()
        .filter(|r| input.required_capabilities.iter().all(|cap| r.capabilities.contains(cap) || r.capabilities.iter().any(|c| c == "*")))
        .collect();
    if capable.is_empty() {
        return Err(format!(
            "No available remote runners possess the required capabilities: [{}].",
            input.required_capabilities.join(", ")
        ));
    }
    let mut eligible = capable;
    if let Some(tags) = input.required_tags.as_ref().filter(|t| !t.is_empty()) {
        eligible.retain(|r| tags.iter().all(|t| r.tags.contains(t)));
        if eligible.is_empty() {
            return Err(format!("No available remote runners match the required tags: [{}].", tags.join(", ")));
        }
    }
    let selected = &eligible[0];
    let runner = update_runner_status(db, &selected.id, "busy", Some(Some(&input.run_id)))?;
    let lease = grant_lease(
        db,
        GrantLease {
            runner_id: selected.id.clone(),
            run_id: input.run_id,
            capabilities: input.required_capabilities,
            duration_seconds: Some(input.lease_duration_seconds.unwrap_or(DEFAULT_LEASE_SECONDS)),
        },
    )?;
    Ok((runner, lease))
}

/// `releaseRunner`.
pub fn release_runner(db: &Db, runner_id: &str, run_id: &str) -> Result<Runner> {
    let runner = get_runner(db, runner_id)?.ok_or_else(|| format!("Runner '{runner_id}' not found."))?;
    if runner.current_run_id.as_deref() == Some(run_id) || runner.status == "busy" {
        let next = if runner.status == "draining" { "offline" } else { "online" };
        return update_runner_status(db, runner_id, next, Some(None));
    }
    Ok(runner)
}

// ------------------------------------------------------------------ reconciliation

pub struct Reconcile {
    pub run_id: String,
    pub runner_id: String,
    pub lease_token: String,
    pub status: String,
    pub output_summary: String,
    pub artifacts: Vec<Value>,
    pub tool_calls_count: i64,
    pub duration_ms: i64,
}

/// `reconcileResult`: verifies the lease, records the result, updates the run/task, consumes
/// the lease (replay defense) and releases the runner.
pub fn reconcile_result(db: &Db, input: Reconcile) -> Result<RunResult> {
    let (lease, stored) = active_lease_by_run(db, &input.run_id)?
        .ok_or_else(|| format!("Capability Lease 'No active capability lease found for run '{}'.' has expired or is invalid.", input.run_id))?;
    if lease.runner_id != input.runner_id {
        return Err(format!("Runner mismatch: Lease assigned to '{}', not '{}'.", lease.runner_id, input.runner_id));
    }
    if !lease_token_matches(&input.lease_token, &stored) {
        return Err("Invalid capability lease token provided for result reconciliation.".into());
    }
    let now = now_ms();
    let result = RunResult {
        id: format!("res-{}", uuid::Uuid::new_v4()),
        run_id: input.run_id.clone(),
        runner_id: input.runner_id.clone(),
        lease_id: lease.id.clone(),
        status: input.status.clone(),
        output_summary: input.output_summary,
        artifacts: input.artifacts,
        tool_calls_count: input.tool_calls_count,
        duration_ms: input.duration_ms,
        reconciled_at: now,
    };
    db.tx(|tx| {
        tx.execute(
            "INSERT INTO remote_execution_results (id, run_id, runner_id, lease_id, status, output_summary, artifacts_json, tool_calls_count, duration_ms, reconciled_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                result.id,
                result.run_id,
                result.runner_id,
                result.lease_id,
                result.status,
                result.output_summary,
                serde_json::to_string(&result.artifacts).unwrap_or_else(|_| "[]".into()),
                result.tool_calls_count,
                result.duration_ms,
                result.reconciled_at
            ],
        )?;
        tx.execute("UPDATE agent_runs SET status = ?2, ended_at = ?3 WHERE run_id = ?1", params![input.run_id, input.status, now])?;
        let task_id: Option<String> = tx.query_row("SELECT task_id FROM agent_runs WHERE run_id = ?1", [&input.run_id], |r| r.get(0)).optional()?;
        if let Some(task_id) = task_id {
            let task_status = if input.status == "completed" { "completed" } else { "failed" };
            tx.execute("UPDATE tasks SET status = ?2, updated_at = ?3 WHERE task_id = ?1", params![task_id, task_status, now])?;
        }
        Ok(())
    })
    .map_err(db_err)?;
    consume_lease(db, &lease.id)?;
    release_runner(db, &input.runner_id, &input.run_id)?;
    Ok(result)
}

pub fn list_execution_results(db: &Db, runner_id: Option<&str>, run_id: Option<&str>, limit: Option<usize>) -> Result<Vec<RunResult>> {
    let rows = db
        .with(|c| {
            let mut stmt = c.prepare("SELECT * FROM remote_execution_results ORDER BY reconciled_at DESC, rowid DESC")?;
            let rows = stmt
                .query_map([], |r| {
                    let artifacts: String = r.get("artifacts_json")?;
                    Ok(RunResult {
                        id: r.get("id")?,
                        run_id: r.get("run_id")?,
                        runner_id: r.get("runner_id")?,
                        lease_id: r.get("lease_id")?,
                        status: r.get("status")?,
                        output_summary: r.get("output_summary")?,
                        artifacts: serde_json::from_str::<Vec<Value>>(&artifacts).unwrap_or_default().into_iter().filter(Value::is_object).collect(),
                        tool_calls_count: r.get("tool_calls_count")?,
                        duration_ms: r.get("duration_ms")?,
                        reconciled_at: r.get("reconciled_at")?,
                    })
                })?
                .collect::<rusqlite::Result<Vec<_>>>();
            rows
        })
        .map_err(db_err)?;
    let filtered = rows.into_iter().filter(|r| runner_id.is_none_or(|x| r.runner_id == x)).filter(|r| run_id.is_none_or(|x| r.run_id == x));
    Ok(match limit {
        Some(n) => filtered.take(n).collect(),
        None => filtered.collect(),
    })
}

// ------------------------------------------------------------------ reaper

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ReapReport {
    pub reaped_runners_count: usize,
    pub revoked_leases_count: usize,
    pub orphaned_runs_cleaned: usize,
}

/// `reapStaleRunners`: runners silent for longer than `timeout_ms` go offline, lose their
/// leases, and their in-flight run is failed with `RUNNER_TIMEOUT_STALE`.
pub fn reap_stale_runners(db: &Db, timeout_ms: i64) -> Result<ReapReport> {
    let now = now_ms();
    let mut report = ReapReport::default();
    for runner in list_runners(db, None, None)? {
        if runner.status == "offline" {
            continue;
        }
        let idle = now - runner.last_heartbeat_at;
        if idle <= timeout_ms {
            continue;
        }
        update_runner_status(db, &runner.id, "offline", Some(None))?;
        report.reaped_runners_count += 1;
        report.revoked_leases_count += revoke_leases_for_runner(db, &runner.id)?;
        if let Some(run_id) = &runner.current_run_id {
            let message = format!("Remote runner '{}' missed heartbeat for {}s. Leases revoked.", runner.name, (idle as f64 / 1000.0).round() as i64);
            let updated = db.with(|c| {
                c.execute(
                    "UPDATE agent_runs SET status = 'failed', failure_code = 'RUNNER_TIMEOUT_STALE', failure_message = ?2, ended_at = ?3 WHERE run_id = ?1",
                    params![run_id, message, now],
                )
            });
            match updated {
                Ok(_) => report.orphaned_runs_cleaned += 1,
                Err(e) => log::warn!("reaper could not fail run {run_id}: {e}"),
            }
        }
        log::info!("remote runner {} reaped after {}ms without heartbeat", runner.id, idle);
    }
    Ok(report)
}

// ------------------------------------------------------------------ isolation guard

static SENSITIVE_SEGMENT: once_cell::sync::Lazy<regex::Regex> = once_cell::sync::Lazy::new(|| {
    regex::Regex::new(r"(?i)(^\.env|\.git|\.ssh|id_rsa|id_ed25519|credentials\.json|\.npmrc|\.pypirc)").expect("valid regex")
});

fn isolation(message: impl std::fmt::Display) -> String {
    format!("Remote Runner Isolation violation: {message}")
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// `RemoteRunnerIsolationGuard.validateSandboxPath`: the resolved path must stay inside the
/// workspace root and avoid sensitive files.
pub fn validate_sandbox_path(target: &str, workspace_root: &str) -> Result<PathBuf> {
    if target.is_empty() || workspace_root.is_empty() {
        return Err(isolation("Path and workspace root must both be specified."));
    }
    if target.contains('\0') {
        return Err(isolation("Null byte injection detected in path."));
    }
    let root = lexical_normalize(Path::new(workspace_root));
    let resolved = lexical_normalize(&root.join(target));
    let rel = match resolved.strip_prefix(&root) {
        Ok(rel) => rel.to_path_buf(),
        Err(_) => return Err(isolation(format!("Path traversal escape blocked: target '{target}' is outside workspace root."))),
    };
    for part in rel.components() {
        let part = part.as_os_str().to_string_lossy();
        if SENSITIVE_SEGMENT.is_match(&part) {
            return Err(isolation(format!("Access to sensitive workspace path '{part}' is restricted for remote runners.")));
        }
    }
    Ok(resolved)
}

/// `validateNetworkEgress`: http(s) only, no private/loopback/metadata targets (the shared SSRF
/// rules), then the domain allowlist (`*` allows any public host).
pub fn validate_network_egress(raw_url: &str, allowed_domains: &[String]) -> Result<()> {
    let parsed = url::Url::parse(raw_url).map_err(|_| isolation(format!("Invalid URL string: '{raw_url}'.")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(isolation(format!("Restricted protocol '{}:'. Remote runners may only connect via HTTP/HTTPS.", parsed.scheme())));
    }
    let host = parsed.host_str().unwrap_or_default().to_ascii_lowercase();
    if ssrf::validate_target(raw_url, ssrf::Options::STRICT).is_err() {
        return Err(isolation(format!("SSRF blocked: Remote runner attempted connection to restricted address '{host}'.")));
    }
    if !allowed_domains.is_empty() && !allowed_domains.iter().any(|d| d == "*") {
        let ok = allowed_domains.iter().any(|d| {
            let d = d.to_ascii_lowercase();
            let d = d.trim_start_matches('*').trim_start_matches('.');
            host == d || host.ends_with(&format!(".{d}"))
        });
        if !ok {
            return Err(isolation(format!("Domain '{host}' is not in the allowed sandbox network egress list: [{}].", allowed_domains.join(", "))));
        }
    }
    Ok(())
}
