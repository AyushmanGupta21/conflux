//! MCP security boundary (port of `security/mcpBoundary.ts`, `mcp/mcpFilesystemGuard.ts`,
//! `mcp/mcpNetworkGuard.ts`, the redaction in `mcp/mcpAuditLogger.ts` and
//! `security/shellSafety.ts#validateCommandSafety`).
//!
//! - server configs: executable/argument injection checks and the capability whitelist,
//! - tool arguments: workspace containment + sensitive files, SSRF + domain allowlist, shell
//!   metacharacters in `command`/`cmd`/`script`,
//! - audit parameters and tool output: secrets redacted (tool output is untrusted data).

use std::path::Path;

use once_cell::sync::Lazy;
use regex::Regex;
use serde_json::{Map, Value};

use crate::domains::checks::truncate_chars;
use crate::fs::pathsafe;
use crate::services::{redact, ssrf};

pub const KNOWN_CAPABILITIES: [&str; 6] = ["files:read", "files:write", "terminal:write", "network:outbound", "mcp:invoke", "tools:custom"];

const SHELL_METACHARS: [char; 11] = [';', '&', '|', '`', '$', '<', '>', '^', '!', '\n', '\r'];

pub fn security_error(server_id: &str, tool: &str, reason: impl std::fmt::Display) -> String {
    format!("Security policy blocked MCP tool '{tool}' on server '{server_id}': {reason}")
}

/// `validateCommandSafety(command, args)`.
pub fn validate_command_safety(command: &str, args: &[String]) -> Result<(), String> {
    if command.contains('\0') {
        return Err("Command contains null bytes.".into());
    }
    let found: Vec<String> = SHELL_METACHARS.iter().filter(|c| command.contains(**c)).map(|c| c.to_string()).collect();
    if !found.is_empty() {
        return Err(format!("Command executable contains prohibited shell metacharacters: {}", found.join(", ")));
    }
    for (i, arg) in args.iter().enumerate() {
        if arg.contains('\0') {
            return Err(format!("Argument at index {i} contains null bytes."));
        }
        if arg.contains("$(") || arg.contains('`') || arg.contains("${") {
            return Err(format!("Argument at index {i} contains subshell evaluation syntax."));
        }
    }
    Ok(())
}

/// `McpSecurityBoundary.validateServerConfig`: every problem found.
pub fn validate_server_config(id: &str, command: &str, args: &[String], allowed_capabilities: &[String]) -> Vec<String> {
    let mut errors = Vec::new();
    if id.trim().is_empty() {
        errors.push("Server ID must be a non-empty string.".to_string());
    }
    if command.trim().is_empty() {
        errors.push("Server command must be a non-empty string.".to_string());
    } else if let Err(reason) = validate_command_safety(command, args) {
        errors.push(format!("Server executable or arguments unsafe: {reason}"));
    }
    for cap in allowed_capabilities {
        if !KNOWN_CAPABILITIES.contains(&cap.as_str()) {
            errors.push(format!("Unknown or prohibited capability declared: '{cap}'."));
        }
    }
    errors
}

// ------------------------------------------------------------------ filesystem guard

static SENSITIVE_FILES: Lazy<Vec<Regex>> = Lazy::new(|| {
    [r"(?i)^\.env(\..+)?$", r"(?i)^id_rsa", r"(?i)^id_ed25519", r"(?i)\.pem$", r"(?i)\.key$", r"(?i)\.pfx$", r"(?i)\.p12$", r"(?i)\.git[/\\]config", r"(?i)\.git[/\\]hooks"]
        .iter()
        .map(|p| Regex::new(p).expect("valid pattern"))
        .collect()
});
static WINDOWS_DIR: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)^[a-z]:\\windows").expect("valid pattern"));

const PATH_KEYS: [&str; 10] = ["path", "file", "dir", "dest", "destination", "target", "source", "filename", "filepath", "directory"];
const URL_KEYS: [&str; 6] = ["url", "uri", "endpoint", "webhook", "targeturl", "apiurl"];

/// `McpFilesystemGuard.sanitizeParameters`: path-like string arguments must not name sensitive
/// files or system directories and are resolved inside the workspace (absolute results replace
/// them). Without a workspace root the arguments pass through unchanged, like the TS.
pub fn sanitize_fs_params(server_id: &str, tool: &str, params: &Map<String, Value>, workspace_root: Option<&Path>) -> Result<Map<String, Value>, String> {
    let Some(root) = workspace_root else { return Ok(params.clone()) };
    let mut out = params.clone();
    for (key, value) in params {
        let Some(value) = value.as_str() else { continue };
        let lower = key.to_lowercase();
        if !PATH_KEYS.iter().any(|p| lower.contains(p)) {
            continue;
        }
        let basename = value.rsplit(['/', '\\']).next().unwrap_or(value);
        if SENSITIVE_FILES.iter().any(|re| re.is_match(basename) || re.is_match(value)) {
            return Err(security_error(server_id, tool, format!("Access to protected sensitive file '{basename}' is prohibited.")));
        }
        if value.starts_with("/etc") || value.starts_with("/var") || value.starts_with("/usr") || WINDOWS_DIR.is_match(value) {
            return Err(security_error(server_id, tool, format!("Access to system directory '{value}' is prohibited.")));
        }
        let resolved = pathsafe::resolve_within(root, value)
            .map_err(|e| security_error(server_id, tool, format!("Filesystem sandbox violation in parameter '{key}': {}", e.0)))?;
        out.insert(key.clone(), Value::String(resolved.to_string_lossy().into_owned()));
    }
    Ok(out)
}

/// Boundary rule: `command` / `cmd` / `script` arguments may not chain or substitute commands.
pub fn validate_command_params(server_id: &str, tool: &str, params: &Map<String, Value>) -> Result<(), String> {
    for (key, value) in params {
        let lower = key.to_lowercase();
        if !matches!(lower.as_str(), "command" | "cmd" | "script") {
            continue;
        }
        if let Some(v) = value.as_str() {
            validate_command_safety(v, &[]).map_err(|reason| security_error(server_id, tool, format!("Command injection detected in parameter '{key}': {reason}")))?;
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ network guard

/// `McpNetworkGuard.validateParameters`: unsafe protocols, SSRF (DNS-checked, strict) and the
/// manifest's domain allowlist.
pub async fn validate_network_params(
    server_id: &str,
    tool: &str,
    params: &Map<String, Value>,
    allowed_domains: &[String],
    opts: ssrf::Options,
) -> Result<(), String> {
    for (key, value) in params {
        let Some(value) = value.as_str() else { continue };
        let lower = key.to_lowercase();
        let is_http = value.starts_with("http://") || value.starts_with("https://");
        if !URL_KEYS.iter().any(|p| lower.contains(p)) && !is_http {
            continue;
        }
        if ["file://", "ftp://", "gopher://", "data:"].iter().any(|p| value.starts_with(p)) {
            return Err(security_error(server_id, tool, format!("Unsupported or unsafe protocol in network parameter '{key}': {value}")));
        }
        if !is_http {
            continue;
        }
        if let Err(reason) = ssrf::validate_url_safety(value, opts).await {
            return Err(security_error(server_id, tool, format!("Network SSRF security block for parameter '{key}': {reason}")));
        }
        if !allowed_domains.is_empty() {
            let host = url::Url::parse(value)
                .ok()
                .and_then(|u| u.host_str().map(str::to_lowercase))
                .ok_or_else(|| security_error(server_id, tool, format!("Malformed URL in parameter '{key}': {value}")))?;
            let matched = allowed_domains.iter().any(|d| {
                let d = d.to_lowercase();
                host == d || host.ends_with(&format!(".{d}"))
            });
            if !matched {
                return Err(security_error(
                    server_id,
                    tool,
                    format!("Domain '{host}' is not in the server's allowed domains list: [{}].", allowed_domains.join(", ")),
                ));
            }
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ redaction

static SENSITIVE_KEY: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)(password|secret|token|apikey|api_key|auth|bearer|credential|privkey)").expect("valid pattern"));
static SENSITIVE_VALUE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"(ghp_[a-zA-Z0-9]{20,}|sk-[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|ey[a-zA-Z0-9_-]{20,}\.[a-zA-Z0-9_-]{20,})").expect("valid pattern")
});

/// `redactSecrets` (audit parameters), plus the shared secret detector.
pub fn redact_audit_params(v: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(redact::redact(&SENSITIVE_VALUE.replace_all(s, "[REDACTED_SECRET]"))),
        Value::Array(items) => Value::Array(items.iter().map(redact_audit_params).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, val)| (k.clone(), if SENSITIVE_KEY.is_match(k) { Value::String("[REDACTED]".into()) } else { redact_audit_params(val) }))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Tool output is untrusted: every string is passed through the secret redactor before it can
/// reach the renderer, a model context or the audit log. Nothing in it is ever executed.
pub fn redact_output(v: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(redact::redact(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_output).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, val)| (k.clone(), redact_output(val))).collect()),
        other => other.clone(),
    }
}

/// Server-provided text surfaced in an error (RPC error messages): redacted and bounded.
pub fn safe_text(s: &str) -> String {
    redact::redact(truncate_chars(s.trim(), 500))
}
