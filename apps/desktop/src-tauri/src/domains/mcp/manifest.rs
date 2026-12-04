//! Tool risk classification and capability manifests (port of `mcp/mcpCapabilityManifest.ts`).

use serde_json::Value;

use super::types::{FilesystemScope, Manifest, NetworkScope, Scopes, ToolDefinition};

pub const PROTOCOL_VERSION: &str = "2024-11-05";

/// A tool as listed by the server (`tools/list`).
#[derive(Debug, Clone, PartialEq)]
pub struct RawTool {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Option<Value>,
}

/// `classifyToolRisk`: (risk class, required capability) from the name, description and schema.
pub fn classify_tool_risk(name: &str, description: &str, input_schema: Option<&Value>) -> (&'static str, &'static str) {
    let n = name.to_lowercase();
    let d = description.to_lowercase();
    let schema = input_schema.map(Value::to_string).unwrap_or_else(|| "{}".into()).to_lowercase();
    let name_has = |words: &[&str]| words.iter().any(|w| n.contains(w));

    if name_has(&["exec", "shell", "terminal", "command", "bash", "sh"]) || d.contains("execute command") || d.contains("terminal command") {
        return ("critical", "terminal:write");
    }
    if name_has(&["write", "create", "delete", "remove", "modify", "update"])
        || d.contains("write file")
        || d.contains("delete file")
        || (schema.contains("content") && (schema.contains("path") || schema.contains("file")))
    {
        return ("high", "files:write");
    }
    if name_has(&["fetch", "http", "api", "download", "request"]) || schema.contains("url") || schema.contains("endpoint") {
        return ("medium", "network:outbound");
    }
    if name_has(&["read", "cat", "view", "search"]) || schema.contains("filepath") || schema.contains("filename") {
        return ("medium", "files:read");
    }
    ("low", "mcp:invoke")
}

/// `buildCapabilityManifest`: normalized tools (falling back to `mcp:invoke` when the server
/// does not declare the inferred capability) and the sandbox scopes.
pub fn build_capability_manifest(
    server_id: &str,
    raw_tools: &[RawTool],
    allowed_capabilities: &[String],
    workspace_root: Option<&str>,
    allowed_domains: Option<Vec<String>>,
) -> Manifest {
    let tools = raw_tools
        .iter()
        .map(|raw| {
            let description = raw.description.clone().unwrap_or_default();
            let (risk, capability) = classify_tool_risk(&raw.name, &description, raw.input_schema.as_ref());
            let required_capability = if allowed_capabilities.iter().any(|c| c == capability) { capability } else { "mcp:invoke" };
            ToolDefinition {
                name: raw.name.clone(),
                description,
                input_schema: raw.input_schema.clone(),
                required_capability: required_capability.into(),
                risk_class: risk.into(),
                category: Some("mcp".into()),
                auto_approve: Some(risk == "low"),
                enabled: true,
            }
        })
        .collect();
    Manifest {
        server_id: server_id.into(),
        server_version: Some("1.0.0".into()),
        protocol_version: PROTOCOL_VERSION.into(),
        tools,
        resources: Vec::new(),
        prompts: Vec::new(),
        scopes: Scopes {
            filesystem: FilesystemScope {
                allowed_paths: workspace_root.map(|r| vec![r.to_string()]).unwrap_or_default(),
                read_only: !allowed_capabilities.iter().any(|c| c == "files:write"),
            },
            network: NetworkScope { allowed_domains: allowed_domains.unwrap_or_default(), block_private_ips: true },
        },
    }
}
