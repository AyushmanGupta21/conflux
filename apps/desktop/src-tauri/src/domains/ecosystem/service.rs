//! Ecosystem registries (port of `ecosystem/ecosystemService.ts`, TASK-ECO-001..007): agent and
//! tool manifests with semver versions, HMAC-SHA256 publisher signatures, permission risk
//! scoring, the revocation kill-switch and the automated extension review pipeline.
//!
//! Like the TypeScript service the registries live in memory for the session.
//!
//! Signatures are computed exactly as the TS did: HMAC-SHA256 (root signing secret) over
//! `JSON.stringify({ id, version, author, permissions })`, hex encoded. Deliberate tightenings:
//! - publishing a revoked agent/tool version is refused,
//! - publishing an agent with a signature that does not verify is refused (the TS stored it),
//! - tools can be revoked too ([`EcosystemService::revoke_tool`]; Rust API only — the contract
//!   has no channel for it) and the review pipeline rejects revoked tools,
//! - [`EcosystemService::ensure_agent_allowed`] / [`EcosystemService::ensure_tool_allowed`] are
//!   the gate the agent runtime calls before loading an extension.

use hmac::{Hmac, KeyInit, Mac};
use parking_lot::Mutex;
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::db::now_ms;
use crate::domains::remote_agent::service::constant_time_eq;

/// The TS root signing secret (`EcosystemService.signingSecret`); kept so signatures produced
/// by the Electron app still verify.
pub const DEFAULT_SIGNING_SECRET: &str = "conflux-ecosystem-root-secret";

pub const RISKS: [&str; 4] = ["low", "medium", "high", "critical"];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct AgentPermission {
    pub scope: String,
    pub description: String,
    pub risk: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentManifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub permissions: Vec<AgentPermission>,
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<i64>,
    pub is_deprecated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deprecation_reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ToolManifest {
    pub name: String,
    pub version: String,
    pub author: String,
    pub description: String,
    pub permissions: Vec<String>,
    pub risk_tier: String,
    pub requires_approval: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub published_at: Option<i64>,
}

/// `string[] | "all"`.
#[derive(Debug, Clone, PartialEq)]
pub enum RevokedVersions {
    All,
    Some(Vec<String>),
}

impl RevokedVersions {
    fn covers(&self, version: &str) -> bool {
        match self {
            RevokedVersions::All => true,
            RevokedVersions::Some(list) => list.iter().any(|v| v == version),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct RevocationRecord {
    pub id: String,
    pub revoked_versions: RevokedVersions,
    pub reason: String,
    pub revoked_at: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RevocationStatus {
    pub revoked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewReport {
    pub extension_id: String,
    pub extension_type: String,
    pub verdict: String,
    pub findings: Vec<String>,
    pub risk_score: f64,
    pub evaluated_at: i64,
}

// ------------------------------------------------------------------ manifest validation

fn is_semver(v: &str) -> bool {
    let parts: Vec<&str> = v.split('.').collect();
    parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// Collects zod-style issue paths (`Schema violation: <path>`).
struct Issues(Vec<String>);

impl Issues {
    fn push(&mut self, path: &str) {
        self.0.push(path.to_string());
    }

    fn string(&mut self, obj: &Map<String, Value>, key: &str, min1: bool) -> String {
        match obj.get(key) {
            Some(Value::String(s)) if !min1 || !s.is_empty() => s.clone(),
            _ => {
                self.push(key);
                String::new()
            }
        }
    }

    fn opt_string(&mut self, obj: &Map<String, Value>, key: &str) -> Option<String> {
        match obj.get(key) {
            None => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => {
                self.push(key);
                None
            }
        }
    }

    fn version(&mut self, obj: &Map<String, Value>) -> String {
        match obj.get("version") {
            Some(Value::String(s)) if is_semver(s) => s.clone(),
            _ => {
                self.push("version");
                String::new()
            }
        }
    }

    fn opt_timestamp(&mut self, obj: &Map<String, Value>, key: &str) -> Option<i64> {
        match obj.get(key) {
            None => None,
            Some(Value::Number(n)) => match n.as_f64() {
                Some(f) if f.is_finite() && f.fract() == 0.0 && f >= 0.0 => Some(f as i64),
                _ => {
                    self.push(key);
                    None
                }
            },
            Some(_) => {
                self.push(key);
                None
            }
        }
    }

    fn bool_or(&mut self, obj: &Map<String, Value>, key: &str, default: bool) -> bool {
        match obj.get(key) {
            None => default,
            Some(Value::Bool(b)) => *b,
            Some(_) => {
                self.push(key);
                default
            }
        }
    }

    fn string_list(&mut self, obj: &Map<String, Value>, key: &str) -> Vec<String> {
        match obj.get(key) {
            None => Vec::new(),
            Some(Value::Array(items)) => {
                let mut out = Vec::new();
                for (i, item) in items.iter().enumerate() {
                    match item {
                        Value::String(s) => out.push(s.clone()),
                        _ => self.push(&format!("{key}.{i}")),
                    }
                }
                out
            }
            Some(_) => {
                self.push(key);
                Vec::new()
            }
        }
    }

    fn finish<T>(self, value: T) -> Result<T, Vec<String>> {
        if self.0.is_empty() { Ok(value) } else { Err(self.0) }
    }
}

fn as_object(raw: &Value) -> Result<&Map<String, Value>, Vec<String>> {
    raw.as_object().ok_or_else(|| vec![String::new()])
}

/// `agentManifestSchema.safeParse`: the parsed manifest or the failing paths.
pub fn parse_agent_manifest(raw: &Value) -> Result<AgentManifest, Vec<String>> {
    let obj = as_object(raw)?;
    let mut issues = Issues(Vec::new());
    let id = issues.string(obj, "id", true);
    let name = issues.string(obj, "name", true);
    let version = issues.version(obj);
    let author = issues.string(obj, "author", true);
    let description = issues.string(obj, "description", true);
    let mut permissions = Vec::new();
    match obj.get("permissions") {
        None => {}
        Some(Value::Array(items)) => {
            for (i, item) in items.iter().enumerate() {
                let Some(p) = item.as_object() else {
                    issues.push(&format!("permissions.{i}"));
                    continue;
                };
                let mut field = |key: &str| match p.get(key) {
                    Some(Value::String(s)) if !s.is_empty() => s.clone(),
                    _ => {
                        issues.push(&format!("permissions.{i}.{key}"));
                        String::new()
                    }
                };
                let scope = field("scope");
                let description = field("description");
                let risk = field("risk");
                if !risk.is_empty() && !RISKS.contains(&risk.as_str()) {
                    issues.push(&format!("permissions.{i}.risk"));
                }
                permissions.push(AgentPermission { scope, description, risk });
            }
        }
        Some(_) => issues.push("permissions"),
    }
    let tags = issues.string_list(obj, "tags");
    let signature = issues.opt_string(obj, "signature");
    let published_at = issues.opt_timestamp(obj, "publishedAt");
    let is_deprecated = issues.bool_or(obj, "isDeprecated", false);
    let deprecation_reason = issues.opt_string(obj, "deprecationReason");
    issues.finish(AgentManifest {
        id,
        name,
        version,
        author,
        description,
        permissions,
        tags,
        signature,
        published_at,
        is_deprecated,
        deprecation_reason,
    })
}

/// `toolManifestSchema.safeParse`.
pub fn parse_tool_manifest(raw: &Value) -> Result<ToolManifest, Vec<String>> {
    let obj = as_object(raw)?;
    let mut issues = Issues(Vec::new());
    let name = issues.string(obj, "name", true);
    let version = issues.version(obj);
    let author = issues.string(obj, "author", true);
    let description = issues.string(obj, "description", true);
    let permissions = issues.string_list(obj, "permissions");
    let risk_tier = match obj.get("riskTier") {
        None => "low".to_string(),
        Some(Value::String(s)) if RISKS.contains(&s.as_str()) => s.clone(),
        Some(_) => {
            issues.push("riskTier");
            "low".to_string()
        }
    };
    let requires_approval = issues.bool_or(obj, "requiresApproval", false);
    let published_at = issues.opt_timestamp(obj, "publishedAt");
    issues.finish(ToolManifest { name, version, author, description, permissions, risk_tier, requires_approval, published_at })
}

pub fn schema_findings(paths: &[String]) -> Vec<String> {
    paths.iter().map(|p| format!("Schema violation: {p}")).collect()
}

// ------------------------------------------------------------------ JSON.stringify / hashing

/// `JSON.stringify` for one value. serde_json keeps object keys sorted, so `key_order` lists
/// the keys whose order JavaScript would have preserved (zod emits schema order); any other
/// keys follow alphabetically.
fn js_stringify_ordered(v: &Value, key_order: &[&str]) -> String {
    match v {
        Value::Object(map) => {
            let mut keys: Vec<&String> = key_order.iter().filter_map(|k| map.get_key_value(*k).map(|(k, _)| k)).collect();
            keys.extend(map.keys().filter(|k| !key_order.contains(&k.as_str())));
            let parts: Vec<String> = keys.iter().map(|k| format!("{}:{}", Value::String((*k).clone()), map[k.as_str()])).collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(items) => {
            let parts: Vec<String> = items.iter().map(|i| js_stringify_ordered(i, key_order)).collect();
            format!("[{}]", parts.join(","))
        }
        other => other.to_string(),
    }
}

/// The signed payload: `JSON.stringify({ id, version, author, permissions })` over the given
/// (raw or parsed) manifest. Absent fields are omitted, exactly like `undefined` in JS.
pub fn signing_payload(manifest: &Value) -> String {
    let mut parts = Vec::new();
    for key in ["id", "version", "author", "permissions"] {
        if let Some(v) = manifest.get(key) {
            let rendered = if key == "permissions" { js_stringify_ordered(v, &["scope", "description", "risk"]) } else { v.to_string() };
            parts.push(format!("\"{key}\":{rendered}"));
        }
    }
    format!("{{{}}}", parts.join(","))
}

pub fn hmac_hex(secret: &[u8], payload: &[u8]) -> String {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(payload);
    hex::encode(mac.finalize().into_bytes())
}

/// `computeSha256` from `@conflux/tool-sdk` (tool execution provenance): SHA-256 of
/// `JSON.stringify(data ?? null)`. Object keys hash in serde_json's (sorted) order.
pub fn compute_sha256(data: &Value) -> String {
    hex::encode(Sha256::digest(data.to_string().as_bytes()))
}

/// `DesktopToolRegistry.verifyResultProvenance`.
pub fn verify_result_provenance(input_hash: &str, output_hash: &str, raw_input: &Value, raw_output: &Value) -> bool {
    constant_time_eq(input_hash.as_bytes(), compute_sha256(raw_input).as_bytes())
        && constant_time_eq(output_hash.as_bytes(), compute_sha256(raw_output).as_bytes())
}

/// `compareSemver` (numeric major/minor/patch).
pub fn compare_semver(a: &str, b: &str) -> std::cmp::Ordering {
    let parse = |v: &str| -> Vec<u128> { v.split('.').map(|p| p.parse::<u128>().unwrap_or(0)).collect() };
    let (pa, pb) = (parse(a), parse(b));
    for i in 0..3 {
        let (x, y) = (pa.get(i).copied().unwrap_or(0), pb.get(i).copied().unwrap_or(0));
        if x != y {
            return x.cmp(&y);
        }
    }
    std::cmp::Ordering::Equal
}

/// `calculateRiskScore`.
pub fn calculate_risk_score(permissions: &[AgentPermission]) -> (f64, &'static str) {
    let mut score = 0.0;
    let mut highest = "low";
    for p in permissions {
        score += match p.risk.as_str() {
            "medium" => 30.0,
            "high" => 60.0,
            "critical" => 100.0,
            _ => 10.0,
        };
        match p.risk.as_str() {
            "critical" => highest = "critical",
            "high" if highest != "critical" => highest = "high",
            "medium" if highest == "low" => highest = "medium",
            _ => {}
        }
    }
    (score, highest)
}

// ------------------------------------------------------------------ service

/// Versions of one item in publication order (`Map.set` keeps the original slot on update).
type Versions<T> = Vec<(String, T)>;

#[derive(Default)]
struct Registries {
    agents: Vec<(String, Versions<AgentManifest>)>,
    tools: Vec<(String, Versions<ToolManifest>)>,
    agent_revocations: Vec<RevocationRecord>,
    tool_revocations: Vec<RevocationRecord>,
}

fn upsert<T>(list: &mut Vec<(String, Versions<T>)>, key: &str, version: &str, value: T) {
    let idx = match list.iter().position(|(k, _)| k == key) {
        Some(i) => i,
        None => {
            list.push((key.to_string(), Vec::new()));
            list.len() - 1
        }
    };
    let versions = &mut list[idx].1;
    match versions.iter_mut().find(|(v, _)| v == version) {
        Some(slot) => slot.1 = value,
        None => versions.push((version.to_string(), value)),
    }
}

fn pick<T: Clone>(list: &[(String, Versions<T>)], key: &str, version: Option<&str>) -> Option<T> {
    let versions = &list.iter().find(|(k, _)| k == key)?.1;
    match version {
        Some(v) => versions.iter().find(|(ver, _)| ver == v).map(|(_, m)| m.clone()),
        // Highest semver; equal versions keep publication order (stable sort, like the TS).
        None => versions.iter().rev().max_by(|a, b| compare_semver(&a.0, &b.0)).map(|(_, m)| m.clone()),
    }
}

fn revocation_status(list: &[RevocationRecord], id: &str, version: &str) -> RevocationStatus {
    match list.iter().find(|r| r.id == id) {
        Some(r) if r.revoked_versions.covers(version) => RevocationStatus { revoked: true, reason: Some(r.reason.clone()) },
        _ => RevocationStatus { revoked: false, reason: None },
    }
}

fn set_revocation(list: &mut Vec<RevocationRecord>, record: RevocationRecord) {
    list.retain(|r| r.id != record.id);
    list.push(record);
}

pub struct EcosystemService {
    signing_secret: String,
    inner: Mutex<Registries>,
}

impl Default for EcosystemService {
    fn default() -> Self {
        Self::new(DEFAULT_SIGNING_SECRET)
    }
}

impl EcosystemService {
    pub fn new(signing_secret: &str) -> Self {
        Self { signing_secret: signing_secret.to_string(), inner: Mutex::new(Registries::default()) }
    }

    /// `signAgent` over a raw or parsed manifest.
    pub fn sign_value(&self, manifest: &Value) -> String {
        hmac_hex(self.signing_secret.as_bytes(), signing_payload(manifest).as_bytes())
    }

    pub fn sign_agent(&self, manifest: &AgentManifest) -> String {
        self.sign_value(&serde_json::to_value(manifest).unwrap_or(Value::Null))
    }

    /// `verifyAgentSignature` on the manifest exactly as received (the channel passes it unparsed).
    pub fn verify_value(&self, manifest: &Value) -> bool {
        let Some(signature) = manifest.get("signature") else { return false };
        let truthy = match signature {
            Value::Null => false,
            Value::Bool(b) => *b,
            Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
            Value::String(s) => !s.is_empty(),
            _ => true,
        };
        if !truthy {
            return false;
        }
        let Some(signature) = signature.as_str() else { return false };
        constant_time_eq(signature.as_bytes(), self.sign_value(manifest).as_bytes())
    }

    pub fn verify_agent(&self, manifest: &AgentManifest) -> bool {
        self.verify_value(&serde_json::to_value(manifest).unwrap_or(Value::Null))
    }

    // ---------------------------------------------------------------- agents

    /// `publishAgent`. Err: (is_validation_error, message).
    pub fn publish_agent(&self, raw: &Value) -> Result<AgentManifest, PublishError> {
        let mut manifest = parse_agent_manifest(raw).map_err(PublishError::Invalid)?;
        let status = self.is_agent_revoked(&manifest.id, &manifest.version);
        if status.revoked {
            return Err(PublishError::Revoked(format!(
                "Agent '{}' version '{}' is revoked: {}",
                manifest.id,
                manifest.version,
                status.reason.unwrap_or_default()
            )));
        }
        match &manifest.signature {
            Some(_) if !self.verify_agent(&manifest) => {
                return Err(PublishError::BadSignature(format!(
                    "Signature verification failed for agent '{}' version '{}'.",
                    manifest.id, manifest.version
                )));
            }
            Some(_) => {}
            None => manifest.signature = Some(self.sign_agent(&manifest)),
        }
        manifest.published_at = Some(manifest.published_at.unwrap_or_else(now_ms));
        upsert(&mut self.inner.lock().agents, &manifest.id, &manifest.version, manifest.clone());
        Ok(manifest)
    }

    pub fn get_agent(&self, id: &str, version: Option<&str>) -> Option<AgentManifest> {
        pick(&self.inner.lock().agents, id, version)
    }

    pub fn list_agents(&self, tag: Option<&str>, author: Option<&str>) -> Vec<AgentManifest> {
        let ids: Vec<String> = self.inner.lock().agents.iter().map(|(k, _)| k.clone()).collect();
        ids.iter()
            .filter_map(|id| self.get_agent(id, None))
            .filter(|a| tag.is_none_or(|t| a.tags.iter().any(|x| x == t)))
            .filter(|a| author.is_none_or(|au| a.author == au))
            .collect()
    }

    pub fn deprecate_agent(&self, id: &str, version: &str, reason: &str) -> bool {
        let mut inner = self.inner.lock();
        let Some((_, versions)) = inner.agents.iter_mut().find(|(k, _)| k == id) else { return false };
        let Some((_, m)) = versions.iter_mut().find(|(v, _)| v == version) else { return false };
        m.is_deprecated = true;
        m.deprecation_reason = Some(reason.to_string());
        true
    }

    pub fn revoke_agent(&self, agent_id: &str, versions: RevokedVersions, reason: &str) -> RevocationRecord {
        let record = RevocationRecord { id: agent_id.into(), revoked_versions: versions, reason: reason.into(), revoked_at: now_ms() };
        set_revocation(&mut self.inner.lock().agent_revocations, record.clone());
        record
    }

    pub fn is_agent_revoked(&self, agent_id: &str, version: &str) -> RevocationStatus {
        revocation_status(&self.inner.lock().agent_revocations, agent_id, version)
    }

    pub fn revocation_list(&self) -> Vec<RevocationRecord> {
        self.inner.lock().agent_revocations.clone()
    }

    /// Runtime gate: the agent must be published, correctly signed and not revoked.
    pub fn ensure_agent_allowed(&self, id: &str, version: Option<&str>) -> Result<AgentManifest, String> {
        let manifest = self.get_agent(id, version).ok_or_else(|| format!("Agent '{id}' is not published in the ecosystem registry."))?;
        let status = self.is_agent_revoked(&manifest.id, &manifest.version);
        if status.revoked {
            return Err(format!("Agent '{}' version '{}' is revoked: {}", manifest.id, manifest.version, status.reason.unwrap_or_default()));
        }
        if !self.verify_agent(&manifest) {
            return Err(format!("Agent '{}' version '{}' failed signature verification.", manifest.id, manifest.version));
        }
        Ok(manifest)
    }

    // ---------------------------------------------------------------- tools

    pub fn publish_tool(&self, raw: &Value) -> Result<ToolManifest, PublishError> {
        let mut manifest = parse_tool_manifest(raw).map_err(PublishError::Invalid)?;
        let status = self.is_tool_revoked(&manifest.name, &manifest.version);
        if status.revoked {
            return Err(PublishError::Revoked(format!(
                "Tool '{}' version '{}' is revoked: {}",
                manifest.name,
                manifest.version,
                status.reason.unwrap_or_default()
            )));
        }
        manifest.published_at = Some(manifest.published_at.unwrap_or_else(now_ms));
        upsert(&mut self.inner.lock().tools, &manifest.name, &manifest.version, manifest.clone());
        Ok(manifest)
    }

    pub fn get_tool(&self, name: &str, version: Option<&str>) -> Option<ToolManifest> {
        pick(&self.inner.lock().tools, name, version)
    }

    pub fn list_tools(&self) -> Vec<ToolManifest> {
        let names: Vec<String> = self.inner.lock().tools.iter().map(|(k, _)| k.clone()).collect();
        names.iter().filter_map(|n| self.get_tool(n, None)).collect()
    }

    pub fn revoke_tool(&self, name: &str, versions: RevokedVersions, reason: &str) -> RevocationRecord {
        let record = RevocationRecord { id: name.into(), revoked_versions: versions, reason: reason.into(), revoked_at: now_ms() };
        set_revocation(&mut self.inner.lock().tool_revocations, record.clone());
        record
    }

    pub fn is_tool_revoked(&self, name: &str, version: &str) -> RevocationStatus {
        revocation_status(&self.inner.lock().tool_revocations, name, version)
    }

    /// Runtime gate for tools: published and not revoked.
    pub fn ensure_tool_allowed(&self, name: &str, version: Option<&str>) -> Result<ToolManifest, String> {
        let tool = self.get_tool(name, version).ok_or_else(|| format!("Tool '{name}' is not published in the ecosystem registry."))?;
        let status = self.is_tool_revoked(&tool.name, &tool.version);
        if status.revoked {
            return Err(format!("Tool '{}' version '{}' is revoked: {}", tool.name, tool.version, status.reason.unwrap_or_default()));
        }
        Ok(tool)
    }

    // ---------------------------------------------------------------- review pipeline

    /// `reviewExtension`.
    pub fn review_extension(&self, raw: &Value, kind: &str) -> ReviewReport {
        let now = now_ms();
        let rejected_schema = |paths: Vec<String>| ReviewReport {
            extension_id: "unknown".into(),
            extension_type: kind.into(),
            verdict: "rejected".into(),
            findings: schema_findings(&paths),
            risk_score: 999.0,
            evaluated_at: now,
        };
        let mut findings = Vec::new();
        let mut verdict = "approved";
        if kind == "agent" {
            let agent = match parse_agent_manifest(raw) {
                Ok(a) => a,
                Err(paths) => return rejected_schema(paths),
            };
            let revoked = self.is_agent_revoked(&agent.id, &agent.version);
            if revoked.revoked {
                findings.push(format!("Agent is on revocation list: {}", revoked.reason.unwrap_or_default()));
                verdict = "rejected";
            }
            if agent.signature.is_some() && !self.verify_agent(&agent) {
                findings.push("Signature verification failed — bundle may be tampered with".to_string());
                verdict = "rejected";
            }
            let (risk_score, highest) = calculate_risk_score(&agent.permissions);
            if highest == "critical" {
                findings.push("Contains critical permissions requiring manual administrator review".to_string());
                if verdict != "rejected" {
                    verdict = "flagged";
                }
            } else if highest == "high" {
                findings.push("Contains high risk permissions".to_string());
                if verdict != "rejected" && risk_score > 100.0 {
                    verdict = "flagged";
                }
            }
            if findings.is_empty() {
                findings.push("Static audit passed cleanly: no anomalous permissions or signature defects".to_string());
            }
            return ReviewReport { extension_id: agent.id, extension_type: "agent".into(), verdict: verdict.into(), findings, risk_score, evaluated_at: now };
        }

        let tool = match parse_tool_manifest(raw) {
            Ok(t) => t,
            Err(paths) => return rejected_schema(paths),
        };
        let risk_score;
        let revoked = self.is_tool_revoked(&tool.name, &tool.version);
        if revoked.revoked {
            findings.push(format!("Tool is on revocation list: {}", revoked.reason.unwrap_or_default()));
            verdict = "rejected";
        }
        if tool.risk_tier == "critical" {
            findings.push("Tool declared critical risk tier requiring approval gate".to_string());
            if verdict != "rejected" {
                verdict = "flagged";
            }
            risk_score = 100.0;
        } else {
            if !revoked.revoked {
                findings.push("Tool manifest passed validation".to_string());
            }
            risk_score = match tool.risk_tier.as_str() {
                "high" => 60.0,
                "medium" => 30.0,
                _ => 10.0,
            };
        }
        ReviewReport { extension_id: tool.name, extension_type: "tool".into(), verdict: verdict.into(), findings, risk_score, evaluated_at: now }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum PublishError {
    /// Manifest schema violations (paths).
    Invalid(Vec<String>),
    Revoked(String),
    BadSignature(String),
}

impl PublishError {
    pub fn message(&self) -> String {
        match self {
            PublishError::Invalid(paths) => format!("Invalid manifest: {}", schema_findings(paths).join("; ")),
            PublishError::Revoked(m) | PublishError::BadSignature(m) => m.clone(),
        }
    }
}
