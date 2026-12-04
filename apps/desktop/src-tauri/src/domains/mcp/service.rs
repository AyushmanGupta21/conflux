//! MCP registry (port of `mcp/mcpRegistry.ts`, `mcpProcessManager.ts`, `mcpPermissionEvaluator.ts`,
//! `mcpHealthMonitor.ts`, `mcpAuditLogger.ts`).
//!
//! Servers live in memory with a best-effort SQLite mirror (`mcp_servers`), exactly like the TS.
//! Every tool invocation — allowed, rejected, approval-gated or failed — writes an
//! `mcp_audit_logs` row with redacted parameters.
//!
//! Deliberate differences from the TS:
//! - `registerServer` applies the `McpSecurityBoundary` config validation (injection checks,
//!   capability whitelist) and SSRF-checks SSE/WebSocket URLs (the TS boundary existed but the
//!   registry never called it),
//! - `listServers(workspaceId)` filters by workspace (the TS returned every server),
//! - an approval-gated invocation is audited too (`reject`, the TS returned silently),
//! - `command`/`cmd`/`script` tool arguments get the boundary's injection check,
//! - tool output is redacted before it is returned or logged.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::{Mutex, RwLock};
use rusqlite::{params, OptionalExtension, Row};
use serde_json::{Map, Value};

use super::guards;
use super::manifest::{build_capability_manifest, RawTool};
use super::transport::{self, McpConnection, DEFAULT_REQUEST_TIMEOUT};
use super::types::*;
use crate::db::{now_ms, Db};
use crate::domains::checks::{parse_string_list, truncate_chars};
use crate::domains::context::{ContextState, McpTool};
use crate::domains::policy::evaluator::{self, EvaluationContext, PolicyStore};
use crate::services::ssrf;

pub const DEGRADED_LATENCY_MS: i64 = 800;
const PING_TIMEOUT: Duration = Duration::from_millis(3000);

pub fn not_found(server_id: &str) -> String {
    format!("MCP Server '{server_id}' not found.")
}

#[derive(Debug, Clone, Default)]
struct HealthMetric {
    consecutive_failures: u32,
}

/// Long-lived MCP state: server records, live connections, health metrics and the tools
/// currently exposed to agents.
pub struct McpState {
    servers: Mutex<HashMap<String, ServerConfig>>,
    connections: Mutex<HashMap<String, Arc<dyn McpConnection>>>,
    health: Mutex<HashMap<String, HealthMetric>>,
    agent_tools: RwLock<BTreeMap<String, Vec<AgentToolSpec>>>,
    context: Option<Arc<ContextState>>,
    /// SSRF rules for SSE/WebSocket servers and tool URL arguments (strict in the app).
    pub net_opts: ssrf::Options,
}

impl McpState {
    pub fn new(context: Option<Arc<ContextState>>, net_opts: ssrf::Options) -> Self {
        Self {
            servers: Mutex::new(HashMap::new()),
            connections: Mutex::new(HashMap::new()),
            health: Mutex::new(HashMap::new()),
            agent_tools: RwLock::new(BTreeMap::new()),
            context,
            net_opts,
        }
    }

    /// Kills every server connection (app exit).
    pub async fn shutdown_all(&self) {
        let conns: Vec<Arc<dyn McpConnection>> = self.connections.lock().drain().map(|(_, c)| c).collect();
        for c in conns {
            c.kill().await;
        }
        self.agent_tools.write().clear();
    }

    /// Number of live connections (tests / diagnostics).
    pub fn live_connections(&self) -> usize {
        self.connections.lock().values().filter(|c| c.is_alive()).count()
    }

    pub fn pid(&self, server_id: &str) -> Option<u32> {
        self.connections.lock().get(server_id).and_then(|c| c.pid())
    }

    fn connection(&self, server_id: &str) -> Option<Arc<dyn McpConnection>> {
        let mut conns = self.connections.lock();
        match conns.get(server_id) {
            Some(c) if c.is_alive() => Some(c.clone()),
            Some(_) => {
                conns.remove(server_id);
                None
            }
            None => None,
        }
    }

    async fn stop_connection(&self, server_id: &str) {
        let conn = self.connections.lock().remove(server_id);
        if let Some(c) = conn {
            c.kill().await;
        }
    }

    fn put(&self, server: &ServerConfig) {
        self.servers.lock().insert(server.id.clone(), server.clone());
    }

    /// The tools agents may call (`mcp__<serverId>__<tool>`), across connected servers.
    pub fn agent_tools(&self) -> Vec<AgentToolSpec> {
        self.agent_tools.read().values().flatten().cloned().collect()
    }

    /// `syncToolsToSystem`: enabled tools of a connected server become agent tools; the
    /// workspace's MCP context source lists every connected server's tools.
    fn sync_tools(&self, server: &ServerConfig) {
        let tools: Vec<AgentToolSpec> = server
            .manifest
            .as_ref()
            .map(|m| m.tools.as_slice())
            .unwrap_or_default()
            .iter()
            .filter(|t| t.enabled && !server.disabled_tools.contains(&t.name))
            .map(|t| AgentToolSpec {
                name: agent_tool_name(&server.id, &t.name),
                description: format!("[MCP: {}] {}", server.name, if t.description.is_empty() { &t.name } else { &t.description }),
                required_capability: t.required_capability.clone(),
                risk: if t.risk_class == "critical" { "high".into() } else { t.risk_class.clone() },
                input_schema: t.input_schema.clone(),
                server_id: server.id.clone(),
                tool_name: t.name.clone(),
            })
            .collect();
        self.agent_tools.write().insert(server.id.clone(), tools);
        self.refresh_context(server.workspace_id.as_deref());
    }

    /// `dismantleToolsFromSystem`.
    fn dismantle_tools(&self, server_id: &str) {
        self.agent_tools.write().remove(server_id);
        let workspace = self.servers.lock().get(server_id).and_then(|s| s.workspace_id.clone());
        self.refresh_context(workspace.as_deref());
    }

    fn refresh_context(&self, workspace_id: Option<&str>) {
        let (Some(ctx), Some(ws)) = (&self.context, workspace_id) else { return };
        let servers = self.servers.lock();
        let tools: Vec<McpTool> = self
            .agent_tools
            .read()
            .iter()
            .filter(|(sid, _)| servers.get(*sid).and_then(|s| s.workspace_id.as_deref()) == Some(ws))
            .flat_map(|(sid, tools)| {
                let manifest = servers.get(sid).and_then(|s| s.manifest.clone());
                tools.iter().map(move |t| McpTool {
                    name: t.name.clone(),
                    description: manifest.as_ref().and_then(|m| m.tools.iter().find(|x| x.name == t.tool_name)).map(|x| x.description.clone()).unwrap_or_default(),
                    server_id: sid.clone(),
                })
            })
            .collect();
        ctx.set_mcp_tools(ws, tools);
    }
}

// ------------------------------------------------------------------ persistence

fn row_to_server(r: &Row<'_>) -> rusqlite::Result<ServerConfig> {
    let manifest: Option<String> = r.get("manifest_json")?;
    Ok(ServerConfig {
        id: r.get("id")?,
        name: r.get("name")?,
        description: r.get("description")?,
        transport: r.get("transport")?,
        command: r.get("command")?,
        args: parse_string_list(&r.get::<_, String>("args_json")?),
        env: serde_json::from_str(&r.get::<_, String>("env_json")?).unwrap_or_default(),
        url: r.get("url")?,
        allowed_capabilities: parse_string_list(&r.get::<_, String>("allowed_capabilities_json")?),
        disabled_tools: parse_string_list(&r.get::<_, String>("disabled_tools_json")?),
        auto_start: r.get::<_, i64>("auto_start")? != 0,
        status: r.get("status")?,
        health_status: r.get("health_status")?,
        last_ping_at: r.get("last_ping_at")?,
        latency_ms: r.get("latency_ms")?,
        restart_count: r.get("restart_count")?,
        workspace_id: r.get("workspace_id")?,
        manifest: manifest.and_then(|m| serde_json::from_str(&m).ok()),
        error_message: r.get("error_message")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

fn json_str<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_string(v).unwrap_or_default()
}

/// Upsert of the full record (best-effort, like the TS).
fn persist_full(db: &Db, s: &ServerConfig) {
    let result = db.with(|c| {
        c.execute(
            "INSERT INTO mcp_servers (id, name, description, transport, command, args_json, env_json, url, allowed_capabilities_json,
               disabled_tools_json, auto_start, status, health_status, last_ping_at, latency_ms, restart_count, consecutive_failures,
               manifest_json, scopes_json, error_message, workspace_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 0, ?17, ?18, ?19, ?20, ?21, ?22)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, description = excluded.description, transport = excluded.transport,
               command = excluded.command, args_json = excluded.args_json, env_json = excluded.env_json, url = excluded.url,
               allowed_capabilities_json = excluded.allowed_capabilities_json, disabled_tools_json = excluded.disabled_tools_json,
               auto_start = excluded.auto_start, status = excluded.status, workspace_id = excluded.workspace_id, updated_at = excluded.updated_at",
            params![
                s.id,
                s.name,
                s.description,
                s.transport,
                s.command,
                json_str(&s.args),
                json_str(&s.env),
                s.url,
                json_str(&s.allowed_capabilities),
                json_str(&s.disabled_tools),
                i64::from(s.auto_start),
                s.status,
                s.health_status,
                s.last_ping_at,
                s.latency_ms,
                s.restart_count,
                s.manifest.as_ref().map(json_str),
                s.manifest.as_ref().map(|m| json_str(&m.scopes)).unwrap_or_else(|| "{}".into()),
                s.error_message,
                s.workspace_id,
                s.created_at,
                s.updated_at
            ],
        )
    });
    if let Err(e) = result {
        log::warn!("mcp server {} not persisted: {e}", s.id);
    }
}

/// `persistServerUpdate` (best-effort).
fn persist_update(db: &Db, s: &ServerConfig) {
    let result = db.with(|c| {
        c.execute(
            "UPDATE mcp_servers SET status = ?2, health_status = ?3, last_ping_at = ?4, latency_ms = ?5, restart_count = ?6,
               manifest_json = ?7, disabled_tools_json = ?8, error_message = ?9, updated_at = ?10 WHERE id = ?1",
            params![
                s.id,
                s.status,
                s.health_status,
                s.last_ping_at,
                s.latency_ms,
                s.restart_count,
                s.manifest.as_ref().map(json_str),
                json_str(&s.disabled_tools),
                s.error_message,
                s.updated_at
            ],
        )
    });
    if let Err(e) = result {
        log::warn!("mcp server {} update not persisted: {e}", s.id);
    }
}

// ------------------------------------------------------------------ audit log

#[derive(Default)]
pub struct AuditInput<'a> {
    pub server_id: &'a str,
    pub server_name: &'a str,
    pub tool_name: &'a str,
    pub action: &'a str,
    pub caller_id: Option<&'a str>,
    pub parameters: Option<&'a Map<String, Value>>,
    pub allowed: bool,
    pub decision_state: &'a str,
    pub reason: Option<&'a str>,
    pub execution_duration_ms: Option<i64>,
    pub output_summary: Option<&'a str>,
    pub error_message: Option<&'a str>,
}

/// `McpAuditLogger.log`: parameters, output and errors are redacted before storage.
pub fn audit(db: &Db, input: AuditInput<'_>) -> AuditLog {
    let entry = AuditLog {
        id: uuid::Uuid::new_v4().to_string(),
        timestamp: now_ms(),
        server_id: input.server_id.into(),
        server_name: input.server_name.into(),
        tool_name: input.tool_name.into(),
        action: input.action.into(),
        caller_id: input.caller_id.map(Into::into),
        parameters: input.parameters.map(|p| guards::redact_audit_params(&Value::Object(p.clone())).to_string()),
        allowed: input.allowed,
        decision_state: input.decision_state.into(),
        reason: input.reason.map(Into::into),
        execution_duration_ms: input.execution_duration_ms,
        output_summary: input.output_summary.map(guards::safe_text),
        error_message: input.error_message.map(guards::safe_text),
    };
    let result = db.with(|c| {
        c.execute(
            "INSERT INTO mcp_audit_logs (id, timestamp, server_id, server_name, tool_name, action, caller_id, parameters_json, allowed,
               decision_state, reason, execution_duration_ms, output_summary, error_message)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                entry.id,
                entry.timestamp,
                entry.server_id,
                entry.server_name,
                entry.tool_name,
                entry.action,
                entry.caller_id,
                entry.parameters,
                i64::from(entry.allowed),
                entry.decision_state,
                entry.reason,
                entry.execution_duration_ms,
                entry.output_summary,
                entry.error_message
            ],
        )
    });
    if let Err(e) = result {
        log::error!("mcp audit write failed: {e}");
    }
    entry
}

/// `listLogs`: newest first, default limit 100.
pub fn list_audit_logs(db: &Db, server_id: Option<&str>, tool_name: Option<&str>, action: Option<&str>, limit: Option<i64>) -> Vec<AuditLog> {
    let mut clauses = Vec::new();
    let mut args: Vec<rusqlite::types::Value> = Vec::new();
    for (col, v) in [("server_id", server_id), ("tool_name", tool_name), ("action", action)] {
        if let Some(v) = v.filter(|v| !v.is_empty()) {
            clauses.push(format!("{col} = ?"));
            args.push(v.to_string().into());
        }
    }
    let where_sql = if clauses.is_empty() { String::new() } else { format!("WHERE {}", clauses.join(" AND ")) };
    args.push(limit.unwrap_or(100).into());
    let result = db.with(|c| {
        let mut stmt = c.prepare(&format!("SELECT * FROM mcp_audit_logs {where_sql} ORDER BY timestamp DESC, rowid DESC LIMIT ?"))?;
        let rows = stmt
            .query_map(rusqlite::params_from_iter(args.iter()), |r| {
                Ok(AuditLog {
                    id: r.get("id")?,
                    timestamp: r.get("timestamp")?,
                    server_id: r.get("server_id")?,
                    server_name: r.get("server_name")?,
                    tool_name: r.get("tool_name")?,
                    action: r.get("action")?,
                    caller_id: r.get("caller_id")?,
                    parameters: r.get("parameters_json")?,
                    allowed: r.get::<_, i64>("allowed")? != 0,
                    decision_state: r.get("decision_state")?,
                    reason: r.get("reason")?,
                    execution_duration_ms: r.get("execution_duration_ms")?,
                    output_summary: r.get("output_summary")?,
                    error_message: r.get("error_message")?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>();
        rows
    });
    result.unwrap_or_else(|e| {
        log::error!("mcp audit read failed: {e}");
        Vec::new()
    })
}

// ------------------------------------------------------------------ registry

pub struct RegisterInput {
    pub id: Option<String>,
    pub name: String,
    pub description: Option<String>,
    pub transport: Option<String>,
    pub command: String,
    pub args: Option<Vec<String>>,
    pub env: Option<BTreeMap<String, String>>,
    pub url: Option<String>,
    pub allowed_capabilities: Option<Vec<String>>,
    pub disabled_tools: Option<Vec<String>>,
    pub auto_start: Option<bool>,
    pub workspace_id: Option<String>,
}

/// Why a registration was refused (`INVALID_PAYLOAD` at the bridge).
#[derive(Debug, Clone, PartialEq)]
pub struct RegisterRefused(pub String);

pub struct EvaluateInput<'a> {
    pub server_id: &'a str,
    pub tool_name: &'a str,
    pub caller_id: Option<&'a str>,
    pub workspace_id: Option<&'a str>,
    pub parameters: Option<&'a Value>,
    pub auto_approved: bool,
}

#[derive(Default, Clone)]
pub struct InvokeOptions {
    /// Filesystem sandbox root for path arguments.
    pub workspace_root: Option<std::path::PathBuf>,
    pub caller_id: Option<String>,
    /// A human approved this call (or the caller passed the TS `autoApproved` override).
    pub auto_approved: bool,
}

/// The MCP registry bound to the database and the policy store.
pub struct McpRegistry<'a> {
    pub state: &'a McpState,
    pub db: &'a Db,
    pub policy: &'a PolicyStore,
}

impl<'a> McpRegistry<'a> {
    pub fn list_servers(&self, workspace_id: Option<&str>) -> Vec<ServerConfig> {
        let rows = self.db.with(|c| {
            let mut stmt = c.prepare("SELECT * FROM mcp_servers")?;
            let rows = stmt.query_map([], row_to_server)?.collect::<rusqlite::Result<Vec<_>>>();
            rows
        });
        let mut servers = self.state.servers.lock();
        match rows {
            Ok(rows) => {
                for row in rows {
                    servers.entry(row.id.clone()).or_insert(row);
                }
            }
            Err(e) => log::warn!("mcp servers not loaded from the database: {e}"),
        }
        let mut list: Vec<ServerConfig> =
            servers.values().filter(|s| workspace_id.filter(|w| !w.is_empty()).is_none_or(|w| s.workspace_id.as_deref() == Some(w))).cloned().collect();
        list.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.id.cmp(&b.id)));
        list
    }

    pub fn get_server(&self, server_id: &str) -> Option<ServerConfig> {
        if let Some(s) = self.state.servers.lock().get(server_id) {
            return Some(s.clone());
        }
        let row = self.db.with(|c| c.query_row("SELECT * FROM mcp_servers WHERE id = ?1", [server_id], row_to_server).optional());
        match row {
            Ok(Some(s)) => {
                self.state.put(&s);
                Some(s)
            }
            Ok(None) => None,
            Err(e) => {
                log::warn!("mcp server lookup failed: {e}");
                None
            }
        }
    }

    /// `registerServer` (validation + boundary checks first). The caller starts the server in
    /// the background when the returned record has `autoStart` and is not revoked.
    pub async fn register_server(&self, input: RegisterInput) -> Result<ServerConfig, RegisterRefused> {
        let id = input.id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let transport = input.transport.unwrap_or_else(|| "stdio".into());
        let args = input.args.unwrap_or_default();
        let allowed = input.allowed_capabilities.unwrap_or_else(|| vec!["mcp:invoke".into(), "files:read".into()]);
        let errors = guards::validate_server_config(&id, &input.command, &args, &allowed);
        if !errors.is_empty() {
            return Err(RegisterRefused(format!("Cannot register MCP server '{id}': {}", errors.join(" "))));
        }
        if transport != "stdio" {
            let raw = input.url.as_deref().filter(|u| !u.trim().is_empty()).ok_or_else(|| RegisterRefused(format!("Transport '{transport}' requires a url.")))?;
            let parsed = url::Url::parse(raw.trim()).map_err(|_| RegisterRefused("url must be a valid URL.".into()))?;
            let expected: &[&str] = if transport == "websocket" { &["ws", "wss"] } else { &["http", "https"] };
            if !expected.contains(&parsed.scheme()) {
                return Err(RegisterRefused(format!("Transport '{transport}' requires a {} URL.", expected.join(": or ") + ":")));
            }
            let mut http = parsed.clone();
            let _ = http.set_scheme(if parsed.scheme() == "wss" { "https" } else if parsed.scheme() == "ws" { "http" } else { parsed.scheme() });
            ssrf::validate_target(http.as_str(), self.state.net_opts).map_err(|reason| RegisterRefused(format!("MCP server URL is not allowed: {reason}")))?;
        }
        let existing = self.get_server(&id);
        let now = now_ms();
        let config = ServerConfig {
            id: id.clone(),
            name: input.name,
            description: input.description.unwrap_or_default(),
            transport,
            command: input.command,
            args,
            env: input.env.unwrap_or_default(),
            url: input.url,
            allowed_capabilities: allowed,
            disabled_tools: input.disabled_tools.unwrap_or_default(),
            auto_start: input.auto_start.unwrap_or(false),
            status: if existing.as_ref().is_some_and(|e| e.status == "revoked") { "revoked".into() } else { "disconnected".into() },
            health_status: "healthy".into(),
            last_ping_at: None,
            latency_ms: None,
            restart_count: existing.as_ref().map(|e| e.restart_count).unwrap_or(0),
            workspace_id: input.workspace_id,
            manifest: existing.as_ref().and_then(|e| e.manifest.clone()),
            error_message: None,
            created_at: existing.as_ref().map(|e| e.created_at).unwrap_or(now),
            updated_at: now,
        };
        self.state.put(&config);
        persist_full(self.db, &config);
        audit(
            self.db,
            AuditInput {
                server_id: &config.id,
                server_name: &config.name,
                tool_name: "*",
                action: "register",
                allowed: true,
                decision_state: "ALLOW",
                reason: Some(&format!("Server '{}' registered.", config.name)),
                ..Default::default()
            },
        );
        Ok(config)
    }

    /// `unregisterServer`: stops (fails when unknown, like the TS) and deletes.
    pub async fn unregister_server(&self, server_id: &str) -> Result<bool, String> {
        self.stop_server(server_id).await?;
        self.state.servers.lock().remove(server_id);
        self.state.health.lock().remove(server_id);
        if let Err(e) = self.db.with(|c| c.execute("DELETE FROM mcp_servers WHERE id = ?1", [server_id])) {
            log::warn!("mcp server {server_id} not deleted: {e}");
        }
        Ok(true)
    }

    /// `startServer`: connect + handshake, discover tools, build the manifest, expose tools.
    pub async fn start_server(&self, server_id: &str) -> Result<ServerConfig, String> {
        let mut server = self.get_server(server_id).ok_or_else(|| not_found(server_id))?;
        if server.status == "revoked" {
            return Err(format!("Cannot start revoked MCP server '{}'.", server.name));
        }
        server.status = "connecting".into();
        self.state.put(&server);
        match self.connect_and_discover(&server).await {
            Ok(manifest) => {
                // A revoke that raced the start wins.
                if self.get_server(server_id).is_some_and(|s| s.status == "revoked") {
                    self.state.stop_connection(server_id).await;
                    return Err(format!("Cannot start revoked MCP server '{}'.", server.name));
                }
                let count = manifest.tools.len();
                server.status = "connected".into();
                server.health_status = "healthy".into();
                server.manifest = Some(manifest);
                server.error_message = None;
                server.updated_at = now_ms();
                self.state.put(&server);
                self.state.sync_tools(&server);
                persist_update(self.db, &server);
                audit(
                    self.db,
                    AuditInput {
                        server_id: &server.id,
                        server_name: &server.name,
                        tool_name: "*",
                        action: "discover",
                        allowed: true,
                        decision_state: "ALLOW",
                        output_summary: Some(&format!("Discovered and registered {count} tool(s).")),
                        ..Default::default()
                    },
                );
                Ok(server)
            }
            Err(e) => {
                server.status = "error".into();
                server.health_status = "unhealthy".into();
                server.error_message = Some(e.clone());
                server.updated_at = now_ms();
                self.state.put(&server);
                persist_update(self.db, &server);
                Err(e)
            }
        }
    }

    async fn connect_and_discover(&self, server: &ServerConfig) -> Result<Manifest, String> {
        self.state.stop_connection(&server.id).await;
        let conn =
            transport::open(&server.id, &server.transport, &server.command, &server.args, &server.env, server.url.as_deref(), self.state.net_opts).await?;
        self.state.connections.lock().insert(server.id.clone(), conn.clone());
        let listed = match transport::request(conn.as_ref(), "tools/list", None, DEFAULT_REQUEST_TIMEOUT).await {
            Ok(v) => v,
            Err(e) => {
                self.state.stop_connection(&server.id).await;
                return Err(e);
            }
        };
        let raw: Vec<RawTool> = listed
            .get("tools")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .filter_map(|t| {
                let name = t.get("name")?.as_str()?.trim();
                if name.is_empty() {
                    return None;
                }
                Some(RawTool {
                    name: truncate_chars(name, 200).to_string(),
                    description: t.get("description").and_then(Value::as_str).map(|d| guards::safe_text(truncate_chars(d, 2000))),
                    input_schema: t.get("inputSchema").filter(|s| s.is_object()).cloned(),
                })
            })
            .collect();
        Ok(build_capability_manifest(&server.id, &raw, &server.allowed_capabilities, None, None))
    }

    /// `stopServer`.
    pub async fn stop_server(&self, server_id: &str) -> Result<ServerConfig, String> {
        let mut server = self.get_server(server_id).ok_or_else(|| not_found(server_id))?;
        self.state.stop_connection(server_id).await;
        self.state.dismantle_tools(server_id);
        if server.status != "revoked" {
            server.status = "disconnected".into();
        }
        server.updated_at = now_ms();
        self.state.put(&server);
        persist_update(self.db, &server);
        Ok(server)
    }

    pub fn get_manifest(&self, server_id: &str) -> Option<Manifest> {
        self.get_server(server_id).and_then(|s| s.manifest)
    }

    /// `updateToolStatus`.
    pub fn update_tool_status(&self, server_id: &str, tool_name: &str, enabled: Option<bool>, auto_approve: Option<bool>) -> Result<ToolDefinition, String> {
        let mut server = self.get_server(server_id).filter(|s| s.manifest.is_some()).ok_or_else(|| format!("MCP Server '{server_id}' or its manifest not found."))?;
        let manifest = server.manifest.as_mut().expect("checked above");
        let tool = manifest.tools.iter_mut().find(|t| t.name == tool_name).ok_or_else(|| format!("Tool '{tool_name}' not found on server '{server_id}'."))?;
        if let Some(enabled) = enabled {
            tool.enabled = enabled;
        }
        if let Some(auto) = auto_approve {
            tool.auto_approve = Some(auto);
        }
        let tool = tool.clone();
        if let Some(enabled) = enabled {
            if enabled {
                server.disabled_tools.retain(|t| t != tool_name);
            } else if !server.disabled_tools.iter().any(|t| t == tool_name) {
                server.disabled_tools.push(tool_name.into());
            }
        }
        server.updated_at = now_ms();
        self.state.put(&server);
        persist_update(self.db, &server);
        if server.status == "connected" {
            self.state.sync_tools(&server);
        }
        Ok(tool)
    }

    /// `evaluatePermission` (`McpPermissionEvaluator.evaluate`): revocation, connection,
    /// enabled, capability whitelist, auto-approval, workspace policy, then risk.
    pub fn evaluate_permission(&self, input: &EvaluateInput<'_>) -> PermissionDecision {
        let Some(server) = self.get_server(input.server_id) else {
            return PermissionDecision::deny("critical", not_found(input.server_id));
        };
        let fallback = ToolDefinition {
            name: input.tool_name.into(),
            description: String::new(),
            input_schema: None,
            required_capability: "mcp:invoke".into(),
            risk_class: "medium".into(),
            category: None,
            auto_approve: None,
            enabled: !server.disabled_tools.iter().any(|t| t == input.tool_name),
        };
        let tool = server.manifest.as_ref().and_then(|m| m.tools.iter().find(|t| t.name == input.tool_name)).cloned().unwrap_or(fallback);
        let workspace_id = input.workspace_id.filter(|w| !w.is_empty()).map(str::to_string).or_else(|| server.workspace_id.clone());
        evaluate(&server, &tool, input, workspace_id.as_deref(), self.db, self.policy)
    }

    /// `invokeTool`: permission gate, approval gate, filesystem/command/network sandboxing,
    /// dispatch, redaction and audit. Never fails: problems are reported in the outcome.
    pub async fn invoke_tool(&self, server_id: &str, tool_name: &str, parameters: &Map<String, Value>, opts: &InvokeOptions) -> InvokeOutcome {
        let start = Instant::now();
        let elapsed = || start.elapsed().as_millis() as i64;
        let fail = |error: String, ms: i64| InvokeOutcome { success: false, result: None, error: Some(error), duration_ms: ms };
        let Some(server) = self.get_server(server_id) else { return fail(not_found(server_id), elapsed()) };
        let caller = opts.caller_id.as_deref();
        let params_value = Value::Object(parameters.clone());
        let reject = |decision: &str, reason: &str, error: &str, params: &Map<String, Value>, ms: i64| {
            audit(
                self.db,
                AuditInput {
                    server_id,
                    server_name: &server.name,
                    tool_name,
                    action: "reject",
                    caller_id: caller,
                    parameters: Some(params),
                    allowed: false,
                    decision_state: decision,
                    reason: Some(reason),
                    execution_duration_ms: Some(ms),
                    error_message: Some(error),
                    ..Default::default()
                },
            );
        };

        let decision = self.evaluate_permission(&EvaluateInput {
            server_id,
            tool_name,
            caller_id: caller,
            workspace_id: None,
            parameters: Some(&params_value),
            auto_approved: opts.auto_approved,
        });
        if !decision.allowed {
            let reason = decision.reason.clone().unwrap_or_else(|| "Permission denied.".into());
            reject(&decision.decision_state, &reason, &reason, parameters, elapsed());
            return fail(reason, elapsed());
        }
        if decision.requires_approval && !opts.auto_approved {
            let error = "Tool execution requires explicit approval.";
            reject(&decision.decision_state, decision.reason.as_deref().unwrap_or(error), error, parameters, elapsed());
            return fail(error.into(), elapsed());
        }

        let sanitized = match guards::sanitize_fs_params(server_id, tool_name, parameters, opts.workspace_root.as_deref())
            .and_then(|p| guards::validate_command_params(server_id, tool_name, &p).map(|_| p))
        {
            Ok(p) => p,
            Err(e) => {
                reject("DENY", "Filesystem sandboxing violation", &e, parameters, elapsed());
                return fail(e, elapsed());
            }
        };
        let domains = server.manifest.as_ref().map(|m| m.scopes.network.allowed_domains.clone()).unwrap_or_default();
        if let Err(e) = guards::validate_network_params(server_id, tool_name, &sanitized, &domains, ssrf::Options::STRICT).await {
            reject("DENY", "Network security violation", &e, &sanitized, elapsed());
            return fail(e, elapsed());
        }

        let call = match self.state.connection(server_id) {
            Some(conn) => {
                let args = serde_json::json!({ "name": tool_name, "arguments": Value::Object(sanitized.clone()) });
                transport::request(conn.as_ref(), "tools/call", Some(args), DEFAULT_REQUEST_TIMEOUT).await
            }
            None => Err(transport::process_error(server_id, "Server process is not running.")),
        };
        let ms = elapsed();
        let base = AuditInput {
            server_id,
            server_name: &server.name,
            tool_name,
            action: "invoke",
            caller_id: caller,
            parameters: Some(&sanitized),
            allowed: true,
            decision_state: "ALLOW",
            execution_duration_ms: Some(ms),
            ..Default::default()
        };
        match call {
            Ok(result) => {
                let result = guards::redact_output(&result);
                let summary: String = result
                    .get("content")
                    .and_then(Value::as_array)
                    .map(|items| {
                        items.iter().map(|c| c.get("text").or_else(|| c.get("data")).and_then(Value::as_str).unwrap_or("")).collect::<Vec<_>>().join("\n")
                    })
                    .unwrap_or_default();
                audit(self.db, AuditInput { output_summary: Some(truncate_chars(&summary, 500)), ..base });
                let is_error = result.get("isError").and_then(Value::as_bool).unwrap_or(false);
                InvokeOutcome { success: !is_error, result: Some(result), error: None, duration_ms: ms }
            }
            Err(e) => {
                audit(self.db, AuditInput { error_message: Some(&e), ..base });
                fail(e, ms)
            }
        }
    }

    /// `checkHealth` (`McpHealthMonitor.checkHealth`).
    pub async fn check_health(&self, server_id: &str) -> HealthReport {
        let Some(mut server) = self.get_server(server_id) else {
            return HealthReport { health_status: "unhealthy".into(), latency_ms: None, status: "disconnected".into() };
        };
        if server.status == "revoked" {
            return HealthReport { health_status: "unhealthy".into(), latency_ms: None, status: "revoked".into() };
        }
        let report = match self.state.connection(server_id) {
            None => {
                self.state.health.lock().entry(server_id.into()).or_default().consecutive_failures += 1;
                HealthReport { health_status: "unhealthy".into(), latency_ms: None, status: "disconnected".into() }
            }
            Some(conn) => {
                let started = Instant::now();
                match transport::request(conn.as_ref(), "ping", None, PING_TIMEOUT).await {
                    Ok(_) => {
                        let latency = started.elapsed().as_millis() as i64;
                        self.state.health.lock().insert(server_id.into(), HealthMetric { consecutive_failures: 0 });
                        let health = if latency > DEGRADED_LATENCY_MS { "degraded" } else { "healthy" };
                        HealthReport { health_status: health.into(), latency_ms: Some(latency), status: "connected".into() }
                    }
                    Err(_) => {
                        let mut health = self.state.health.lock();
                        let metric = health.entry(server_id.into()).or_default();
                        metric.consecutive_failures += 1;
                        let status = if metric.consecutive_failures >= 2 { "unhealthy" } else { "degraded" };
                        HealthReport { health_status: status.into(), latency_ms: None, status: "error".into() }
                    }
                }
            }
        };
        server.health_status = report.health_status.clone();
        server.latency_ms = report.latency_ms;
        server.last_ping_at = Some(now_ms());
        if report.status != server.status {
            server.status = report.status.clone();
        }
        server.updated_at = now_ms();
        self.state.put(&server);
        persist_update(self.db, &server);
        report
    }

    /// `revokeServer`: kill the process, withdraw its tools, mark revoked, audit.
    pub async fn revoke_server(&self, server_id: &str, reason: Option<&str>) -> bool {
        let Some(mut server) = self.get_server(server_id) else { return false };
        self.state.stop_connection(server_id).await;
        self.state.dismantle_tools(server_id);
        let reason = reason.filter(|r| !r.is_empty()).unwrap_or("Server revoked by operator.").to_string();
        server.status = "revoked".into();
        server.health_status = "unhealthy".into();
        server.manifest = None;
        server.error_message = Some(reason.clone());
        server.updated_at = now_ms();
        self.state.put(&server);
        persist_update(self.db, &server);
        audit(
            self.db,
            AuditInput {
                server_id,
                server_name: &server.name,
                tool_name: "*",
                action: "revoke",
                allowed: false,
                decision_state: "DENY",
                reason: Some(&reason),
                ..Default::default()
            },
        );
        log::info!("mcp server {server_id} revoked");
        true
    }

    // ---------------------------------------------------------------- agent runtime API

    /// Invokes an agent-facing tool (`mcp__<serverId>__<tool>`) on behalf of `agent_id`, with the
    /// full permission gate and sandbox rooted at `workspace_root`. Never auto-approved: a tool
    /// that needs approval fails until the runtime obtains one and calls
    /// [`McpRegistry::invoke_tool`] with `auto_approved`.
    pub async fn invoke_agent_tool(&self, system_name: &str, input: &Map<String, Value>, workspace_root: &Path, agent_id: &str) -> Result<Value, String> {
        let spec = self.state.agent_tools().into_iter().find(|t| t.name == system_name).ok_or_else(|| format!("MCP tool '{system_name}' is not available."))?;
        let opts = InvokeOptions { workspace_root: Some(workspace_root.to_path_buf()), caller_id: Some(format!("agent:{agent_id}")), auto_approved: false };
        let outcome = self.invoke_tool(&spec.server_id, &spec.tool_name, input, &opts).await;
        if outcome.success {
            Ok(outcome.result.unwrap_or(Value::Null))
        } else {
            Err(outcome.error.unwrap_or_else(|| "MCP Tool execution failed.".into()))
        }
    }
}

/// `McpPermissionEvaluator.evaluate`.
pub fn evaluate(server: &ServerConfig, tool: &ToolDefinition, input: &EvaluateInput<'_>, workspace_id: Option<&str>, db: &Db, policy: &PolicyStore) -> PermissionDecision {
    if server.status == "revoked" {
        return PermissionDecision::deny("critical", format!("MCP Server '{}' has been revoked. All tool executions are blocked.", server.id));
    }
    if server.status != "connected" {
        return PermissionDecision::deny(&tool.risk_class, format!("MCP Server '{}' is not connected (current status: '{}').", server.id, server.status));
    }
    if !tool.enabled || server.disabled_tools.contains(&tool.name) {
        return PermissionDecision::deny(&tool.risk_class, format!("Tool '{}' is disabled on server '{}'.", tool.name, server.id));
    }
    if !server.allowed_capabilities.contains(&tool.required_capability) {
        return PermissionDecision::deny(
            &tool.risk_class,
            format!("Server '{}' lacks declared capability '{}' required for tool '{}'.", server.id, tool.required_capability, tool.name),
        );
    }
    let auto_approved = input.auto_approved || tool.auto_approve == Some(true);
    if let Some(ws) = workspace_id {
        let empty = Value::Object(Map::new());
        let agent = input.caller_id.unwrap_or("developer");
        let result = evaluator::evaluate(
            db,
            policy,
            &EvaluationContext {
                workspace_id: ws,
                workspace_path: None,
                agent_id: agent,
                tool_name: &tool.name,
                parameters: input.parameters.unwrap_or(&empty),
                tool_risk: Some(&tool.risk_class),
                task_type: None,
                resource_path: None,
            },
        );
        match result.decision.as_str() {
            // An explicit workspace DENY (e.g. secrets files) wins over any approval or auto-approve.
            "DENY" => return PermissionDecision::deny(&result.risk_class, result.reason),
            "ASK_USER" | "REQUIRE_APPROVER" if !auto_approved => {
                return PermissionDecision {
                    allowed: true,
                    requires_approval: true,
                    decision_state: result.decision,
                    risk_class: result.risk_class,
                    reason: Some(if result.reason.is_empty() { "Policy requires human-in-the-loop review.".into() } else { result.reason }),
                };
            }
            _ => {}
        }
    }
    if auto_approved {
        return PermissionDecision {
            allowed: true,
            requires_approval: false,
            decision_state: "ALLOW".into(),
            risk_class: tool.risk_class.clone(),
            reason: Some("Auto-approved by tool configuration.".into()),
        };
    }
    if tool.risk_class == "critical" || tool.risk_class == "high" {
        return PermissionDecision {
            allowed: true,
            requires_approval: true,
            decision_state: "ASK_USER".into(),
            risk_class: tool.risk_class.clone(),
            reason: Some(format!("High risk tool '{}' requires explicit approval before execution.", tool.name)),
        };
    }
    PermissionDecision { allowed: true, requires_approval: false, decision_state: "ALLOW".into(), risk_class: tool.risk_class.clone(), reason: None }
}
