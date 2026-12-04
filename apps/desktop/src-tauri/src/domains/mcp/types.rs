//! MCP records as the renderer sees them (`mcpServerConfigSchema`, `mcpCapabilityManifestSchema`,
//! `mcpToolDefinitionSchema`, `mcpAuditLogSchema` in `packages/ipc/src/channels.ts`).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const TRANSPORTS: [&str; 3] = ["stdio", "sse", "websocket"];
pub const AUDIT_ACTIONS: [&str; 7] = ["register", "discover", "invoke", "approve", "reject", "revoke", "health_check"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub input_schema: Option<Value>,
    pub required_capability: String,
    pub risk_class: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub category: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub auto_approve: Option<bool>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FilesystemScope {
    pub allowed_paths: Vec<String>,
    pub read_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkScope {
    pub allowed_domains: Vec<String>,
    pub block_private_ips: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Scopes {
    pub filesystem: FilesystemScope,
    pub network: NetworkScope,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub server_id: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub server_version: Option<String>,
    pub protocol_version: String,
    pub tools: Vec<ToolDefinition>,
    #[serde(default)]
    pub resources: Vec<Value>,
    #[serde(default)]
    pub prompts: Vec<Value>,
    pub scopes: Scopes,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub id: String,
    pub name: String,
    pub description: String,
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub allowed_capabilities: Vec<String>,
    pub disabled_tools: Vec<String>,
    pub auto_start: bool,
    pub status: String,
    pub health_status: String,
    pub last_ping_at: Option<i64>,
    pub latency_ms: Option<i64>,
    pub restart_count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
    pub manifest: Option<Manifest>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuditLog {
    pub id: String,
    pub timestamp: i64,
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<String>,
    pub allowed: bool,
    pub decision_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_duration_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
}

/// `mcp:evaluatePermission` response.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionDecision {
    pub allowed: bool,
    pub requires_approval: bool,
    pub decision_state: String,
    pub risk_class: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl PermissionDecision {
    pub fn deny(risk: &str, reason: String) -> Self {
        Self { allowed: false, requires_approval: false, decision_state: "DENY".into(), risk_class: risk.into(), reason: Some(reason) }
    }
}

/// `mcp:invokeTool` response.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InvokeOutcome {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub duration_ms: i64,
}

/// `mcp:checkHealth` response.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HealthReport {
    pub health_status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<i64>,
    pub status: String,
}

/// An MCP tool exposed to the agent runtime (`mcp__<serverId>__<tool>`), like the TS
/// `syncToolsToSystem` registration into the agent `toolRegistry`.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentToolSpec {
    pub name: String,
    pub description: String,
    pub required_capability: String,
    /// `low | medium | high` (`critical` maps to `high`, as in the TS).
    pub risk: String,
    pub input_schema: Option<Value>,
    pub server_id: String,
    pub tool_name: String,
}

pub fn agent_tool_name(server_id: &str, tool: &str) -> String {
    format!("mcp__{server_id}__{tool}")
}
