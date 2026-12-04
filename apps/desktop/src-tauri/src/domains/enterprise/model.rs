//! Enterprise contract types (mirrors the zod schemas in `packages/ipc/src/channels.ts`
//! section 73). Field defaults equal the zod `.default(...)` values; [`validate_settings`]
//! and friends are the explicit refinements.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::error::{IpcError, IpcResult};

fn t() -> bool {
    true
}
fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedModelPolicy {
    #[serde(default = "default_providers")]
    pub allowed_providers: Vec<String>,
    #[serde(default = "default_models")]
    pub allowed_models: Vec<String>,
    #[serde(default = "t")]
    pub block_unapproved: bool,
    #[serde(default)]
    pub require_local_for_confidential: bool,
    #[serde(default = "default_max_context")]
    pub max_context_tokens: i64,
}
fn default_providers() -> Vec<String> {
    strings(&["anthropic", "openai", "google", "ollama"])
}
fn default_models() -> Vec<String> {
    strings(&["*"])
}
fn default_max_context() -> i64 {
    200_000
}
impl Default for ApprovedModelPolicy {
    fn default() -> Self {
        Self {
            allowed_providers: default_providers(),
            allowed_models: default_models(),
            block_unapproved: true,
            require_local_for_confidential: false,
            max_context_tokens: default_max_context(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovedToolPolicy {
    #[serde(default = "default_models")]
    pub allowed_mcp_servers: Vec<String>,
    #[serde(default = "default_blocked")]
    pub blocked_shell_commands: Vec<String>,
    #[serde(default = "t")]
    pub auto_approve_safe_tools: bool,
}
fn default_blocked() -> Vec<String> {
    strings(&["rm -rf /", "mkfs", "dd", "format"])
}
impl Default for ApprovedToolPolicy {
    fn default() -> Self {
        Self { allowed_mcp_servers: default_models(), blocked_shell_commands: default_blocked(), auto_approve_safe_tools: true }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeploymentPolicy {
    #[serde(default = "t")]
    pub require_approval_for_production: bool,
    #[serde(default = "one")]
    pub min_reviewers: i64,
    #[serde(default = "default_branches")]
    pub allowed_branches: Vec<String>,
}
fn one() -> i64 {
    1
}
fn default_branches() -> Vec<String> {
    strings(&["main", "release/*"])
}
impl Default for DeploymentPolicy {
    fn default() -> Self {
        Self { require_approval_for_production: true, min_reviewers: 1, allowed_branches: default_branches() }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConcurrencyPolicy {
    #[serde(default = "five")]
    pub max_concurrent_agents_per_user: i64,
    #[serde(default = "twenty")]
    pub max_concurrent_agents_per_org: i64,
    #[serde(default = "minute")]
    pub queue_timeout_ms: i64,
}
fn five() -> i64 {
    5
}
fn twenty() -> i64 {
    20
}
fn minute() -> i64 {
    60_000
}
impl Default for ConcurrencyPolicy {
    fn default() -> Self {
        Self { max_concurrent_agents_per_user: 5, max_concurrent_agents_per_org: 20, queue_timeout_ms: 60_000 }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DataGovernance {
    #[serde(default = "ninety")]
    pub audit_log_retention_days: i64,
    #[serde(default)]
    pub telemetry_disabled: bool,
    #[serde(default = "t")]
    pub enforce_secret_masking: bool,
}
fn ninety() -> i64 {
    90
}
impl Default for DataGovernance {
    fn default() -> Self {
        Self { audit_log_retention_days: 90, telemetry_disabled: false, enforce_secret_masking: true }
    }
}

/// `updatePolicySchema` (organisation override for desktop updates).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdatePolicy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enforced_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_channels: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct PolicySettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_policy: Option<UpdatePolicy>,
    pub approved_models: ApprovedModelPolicy,
    pub approved_tools: ApprovedToolPolicy,
    pub deployment_policy: DeploymentPolicy,
    pub concurrency_policy: ConcurrencyPolicy,
    pub data_governance: DataGovernance,
}

/// `enterprisePolicySettingsSchema.partial()`: each section present replaces the stored one.
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PolicyPatch {
    pub update_policy: Option<UpdatePolicy>,
    pub approved_models: Option<ApprovedModelPolicy>,
    pub approved_tools: Option<ApprovedToolPolicy>,
    pub deployment_policy: Option<DeploymentPolicy>,
    pub concurrency_policy: Option<ConcurrencyPolicy>,
    pub data_governance: Option<DataGovernance>,
}

fn positive(field: &str, v: i64) -> IpcResult<()> {
    if v < 1 {
        return Err(IpcError::invalid(format!("{field} must be a positive integer.")));
    }
    Ok(())
}

impl PolicyPatch {
    pub fn validate(&self) -> IpcResult<()> {
        if let Some(u) = &self.update_policy {
            if let Some(mode) = &u.enforced_mode {
                super::super::checks::one_of("updatePolicy.enforcedMode", mode, &["automatic", "ask", "manual"])?;
            }
            if let Some(channels) = &u.allowed_channels {
                if channels.is_empty() {
                    return Err(IpcError::invalid("updatePolicy.allowedChannels must not be empty."));
                }
                for c in channels {
                    super::super::checks::one_of("updatePolicy.allowedChannels", c, &["stable", "beta", "nightly"])?;
                }
            }
        }
        if let Some(m) = &self.approved_models {
            positive("approvedModels.maxContextTokens", m.max_context_tokens)?;
        }
        if let Some(d) = &self.deployment_policy {
            if d.min_reviewers < 0 {
                return Err(IpcError::invalid("deploymentPolicy.minReviewers must be at least 0."));
            }
        }
        if let Some(c) = &self.concurrency_policy {
            positive("concurrencyPolicy.maxConcurrentAgentsPerUser", c.max_concurrent_agents_per_user)?;
            positive("concurrencyPolicy.maxConcurrentAgentsPerOrg", c.max_concurrent_agents_per_org)?;
            positive("concurrencyPolicy.queueTimeoutMs", c.queue_timeout_ms)?;
        }
        if let Some(g) = &self.data_governance {
            positive("dataGovernance.auditLogRetentionDays", g.audit_log_retention_days)?;
        }
        Ok(())
    }

    pub fn apply(self, s: &mut PolicySettings) {
        if let Some(v) = self.update_policy {
            s.update_policy = Some(v);
        }
        if let Some(v) = self.approved_models {
            s.approved_models = v;
        }
        if let Some(v) = self.approved_tools {
            s.approved_tools = v;
        }
        if let Some(v) = self.deployment_policy {
            s.deployment_policy = v;
        }
        if let Some(v) = self.concurrency_policy {
            s.concurrency_policy = v;
        }
        if let Some(v) = self.data_governance {
            s.data_governance = v;
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Organization {
    pub org_id: String,
    pub name: String,
    pub slug: String,
    pub domain: String,
    pub tier: String,
    pub settings: PolicySettings,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TeamMember {
    pub user_id: String,
    pub role: String,
    pub joined_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Team {
    pub team_id: String,
    pub org_id: String,
    pub name: String,
    pub slug: String,
    pub description: String,
    pub members: Vec<TeamMember>,
    pub project_ids: Vec<String>,
}

// ------------------------------------------------------------------ SSO

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OidcConfig {
    pub issuer_url: String,
    pub client_id: String,
    /// Accepted on input only: stored in the secret store, never persisted here or returned.
    #[serde(default, skip_serializing)]
    pub client_secret: Option<String>,
    #[serde(default = "default_scopes")]
    pub scopes: Vec<String>,
}
fn default_scopes() -> Vec<String> {
    strings(&["openid", "profile", "email"])
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SamlConfig {
    pub entry_point: String,
    pub issuer: String,
    pub cert: String,
    pub callback_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SsoConfig {
    #[serde(default = "none")]
    pub provider_type: String,
    #[serde(default)]
    pub enforce_sso: bool,
    #[serde(default)]
    pub allowed_domains: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oidc: Option<OidcConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub saml: Option<SamlConfig>,
}
fn none() -> String {
    "none".into()
}
impl Default for SsoConfig {
    fn default() -> Self {
        Self { provider_type: none(), enforce_sso: false, allowed_domains: vec![], oidc: None, saml: None }
    }
}

fn url(field: &str, v: &str) -> IpcResult<()> {
    url::Url::parse(v).map(|_| ()).map_err(|_| IpcError::invalid(format!("{field} must be a valid URL.")))
}

fn non_empty(field: &str, v: &str) -> IpcResult<()> {
    super::super::checks::required(field, v)
}

impl SsoConfig {
    /// The zod refinements (`url()`, `min(1)`, enum) on the incoming config.
    pub fn validate_schema(&self) -> IpcResult<()> {
        super::super::checks::one_of("providerType", &self.provider_type, &["none", "oidc", "saml"])?;
        if let Some(o) = &self.oidc {
            url("oidc.issuerUrl", &o.issuer_url)?;
            non_empty("oidc.clientId", &o.client_id)?;
        }
        if let Some(s) = &self.saml {
            url("saml.entryPoint", &s.entry_point)?;
            non_empty("saml.issuer", &s.issuer)?;
            non_empty("saml.cert", &s.cert)?;
            url("saml.callbackUrl", &s.callback_url)?;
        }
        Ok(())
    }

    /// `ssoService.validateConfig`: the configuration is complete for its provider.
    pub fn validation_errors(&self) -> Vec<&'static str> {
        let mut errors = Vec::new();
        match self.provider_type.as_str() {
            "oidc" => match &self.oidc {
                None => errors.push("OIDC provider selected but oidc configuration object is missing."),
                Some(o) => {
                    if !o.issuer_url.starts_with("http") {
                        errors.push("Invalid OIDC issuer URL.");
                    }
                    if o.client_id.trim().is_empty() {
                        errors.push("OIDC client ID must not be empty.");
                    }
                }
            },
            "saml" => match &self.saml {
                None => errors.push("SAML provider selected but saml configuration object is missing."),
                Some(s) => {
                    if !s.entry_point.starts_with("http") {
                        errors.push("Invalid SAML entryPoint URL.");
                    }
                    if s.issuer.trim().is_empty() {
                        errors.push("SAML issuer/EntityID must not be empty.");
                    }
                    if !s.cert.contains("CERTIFICATE") {
                        errors.push("SAML certificate must be a valid PEM-formatted X.509 certificate.");
                    }
                }
            },
            _ => {}
        }
        if self.enforce_sso && self.allowed_domains.is_empty() {
            errors.push("Enforcing SSO requires at least one verified organization domain.");
        }
        errors
    }
}

// ------------------------------------------------------------------ SCIM

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ScimEmail {
    pub value: String,
    pub primary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScimUser {
    pub id: String,
    pub user_name: String,
    pub display_name: String,
    pub emails: Vec<ScimEmail>,
    pub active: bool,
    #[serde(default)]
    pub roles: Vec<String>,
    #[serde(default)]
    pub groups: Vec<String>,
}

/// `Partial<ScimUser>` for updates (`id` is immutable and ignored).
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ScimUserPatch {
    pub user_name: Option<String>,
    pub display_name: Option<String>,
    pub emails: Option<Vec<ScimEmail>>,
    pub active: Option<bool>,
    pub roles: Option<Vec<String>>,
    pub groups: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ScimMember {
    pub value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScimGroup {
    pub id: String,
    pub display_name: String,
    pub members: Vec<ScimMember>,
}

/// A pragmatic `z.string().email()`: `local@domain.tld`, no whitespace.
pub fn is_email(v: &str) -> bool {
    let Some((local, domain)) = v.split_once('@') else { return false };
    !local.is_empty() && !v.chars().any(char::is_whitespace) && !domain.contains('@') && domain.split('.').count() >= 2 && domain.split('.').all(|p| !p.is_empty())
}

pub fn validate_emails(emails: &[ScimEmail]) -> Result<(), String> {
    match emails.iter().find(|e| !is_email(&e.value)) {
        Some(e) => Err(format!("Invalid email address \"{}\".", e.value)),
        None => Ok(()),
    }
}

impl ScimUser {
    pub fn from_payload(payload: Option<&Value>) -> Result<Self, String> {
        let user: ScimUser = serde_json::from_value(payload.cloned().unwrap_or(Value::Null)).map_err(|e| format!("Invalid SCIM User payload: {e}"))?;
        for (field, v) in [("id", &user.id), ("userName", &user.user_name), ("displayName", &user.display_name)] {
            if v.is_empty() {
                return Err(format!("Invalid SCIM User payload: {field} must not be empty."));
            }
        }
        validate_emails(&user.emails)?;
        Ok(user)
    }
}

impl ScimGroup {
    pub fn from_payload(payload: Option<&Value>) -> Result<Self, String> {
        let group: ScimGroup = serde_json::from_value(payload.cloned().unwrap_or(Value::Null)).map_err(|e| format!("Invalid SCIM Group payload: {e}"))?;
        if group.id.is_empty() || group.display_name.is_empty() {
            return Err("Invalid SCIM Group payload: id and displayName must not be empty.".into());
        }
        Ok(group)
    }
}
