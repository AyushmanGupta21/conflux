//! `enterprise:*` channels (port of `ipc/handlers/enterpriseHandlers.ts`,
//! `enterprise/{orgService,teamService,ssoService,scimService,enterprisePolicyService}.ts`).
//!
//! Organisations, teams, SSO configuration and SCIM-provisioned users/groups persist in
//! `<data>/enterprise/state.json` (the TS kept them in memory). The OIDC client secret is
//! moved into the DPAPI secret store and never persisted here or returned to the renderer.
//! SCIM user provisioning maintains the users' `default-project` membership through
//! `authz::set_membership`, so it is enforced by the IPC policy check immediately.
//!
//! Service API: [`org_settings`] + the pure checks in [`policy`] (model, tool/MCP,
//! deployment, concurrency), and [`update_policy`] for the desktop updater.
//!
//! Mutations require `manage:policies` (policy), `manage:project_settings` (SSO) or
//! `manage:members` (SCIM) and are audited.

pub mod model;
pub mod policy;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Manager};

use self::model::{Organization, PolicyPatch, PolicySettings, ScimGroup, ScimMember, ScimUser, ScimUserPatch, SsoConfig, Team, UpdatePolicy};
use super::authz::{self, require_permission, AuthzState, ProjectMembership};
use super::checks::{one_of, required};
use super::security::audit_app_event;
use crate::db::now_ms;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::state::Core;

pub const DEFAULT_ORG_ID: &str = "org-default";
/// The project SCIM-provisioned users become members of (as in the TS).
pub const SCIM_DEFAULT_PROJECT: &str = "default-project";

fn sso_secret_key(org_id: &str) -> String {
    format!("enterprise.sso.{org_id}.oidcClientSecret")
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct State {
    orgs: BTreeMap<String, Organization>,
    teams: BTreeMap<String, Team>,
    sso: BTreeMap<String, SsoConfig>,
    /// Keyed `<org id>:<user id>`.
    scim_users: BTreeMap<String, ScimUser>,
    /// Keyed `<org id>:<group id>`.
    scim_groups: BTreeMap<String, ScimGroup>,
}

impl State {
    fn seeded() -> Self {
        let now = now_ms();
        let mut s = State::default();
        s.orgs.insert(
            DEFAULT_ORG_ID.into(),
            Organization {
                org_id: DEFAULT_ORG_ID.into(),
                name: "Default Organization".into(),
                slug: "default".into(),
                domain: "conflux.local".into(),
                tier: "enterprise".into(),
                settings: PolicySettings::default(),
                created_at: now,
            },
        );
        s.teams.insert(
            "team-default".into(),
            Team {
                team_id: "team-default".into(),
                org_id: DEFAULT_ORG_ID.into(),
                name: "Engineering".into(),
                slug: "engineering".into(),
                description: "Default enterprise engineering team".into(),
                members: vec![],
                project_ids: vec![],
            },
        );
        s
    }
}

pub struct EnterpriseStore {
    file: Option<PathBuf>,
    state: Mutex<State>,
}

/// Mirrors `enterpriseScimSyncResponse`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScimResponse {
    pub status_code: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl ScimResponse {
    fn ok(status_code: i64, data: impl Serialize) -> Self {
        Self { status_code, result: serde_json::to_value(data).ok(), error: None }
    }
    fn err(status_code: i64, error: impl Into<String>) -> Self {
        Self { status_code, result: None, error: Some(error.into()) }
    }
}

impl EnterpriseStore {
    pub fn open(dir: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("state.json");
        let state = std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_else(State::seeded);
        Self { file: Some(file), state: Mutex::new(state) }
    }

    pub fn ephemeral() -> Self {
        Self { file: None, state: Mutex::new(State::seeded()) }
    }

    fn persist(&self, state: &State) {
        let Some(file) = &self.file else { return };
        let tmp = file.with_extension("json.tmp");
        let result = serde_json::to_vec_pretty(state).map_err(anyhow::Error::from).and_then(|b| {
            std::fs::write(&tmp, b)?;
            std::fs::rename(&tmp, file)?;
            Ok(())
        });
        if let Err(e) = result {
            log::error!("enterprise state not persisted: {e}");
        }
    }

    pub fn get_org(&self, org_id: &str) -> Option<Organization> {
        self.state.lock().orgs.get(org_id).cloned()
    }

    pub fn update_policy(&self, org_id: &str, patch: PolicyPatch) -> IpcResult<PolicySettings> {
        patch.validate()?;
        let mut state = self.state.lock();
        let org = state.orgs.get_mut(org_id).ok_or_else(|| IpcError::not_found(format!("Organization with ID \"{org_id}\" not found.")))?;
        patch.apply(&mut org.settings);
        let settings = org.settings.clone();
        self.persist(&state);
        Ok(settings)
    }

    pub fn list_teams(&self, org_id: &str) -> Vec<Team> {
        self.state.lock().teams.values().filter(|t| t.org_id == org_id).cloned().collect()
    }

    pub fn get_sso(&self, org_id: &str) -> SsoConfig {
        self.state.lock().sso.get(org_id).cloned().unwrap_or_default()
    }

    /// Validates, moves the OIDC client secret into `secrets`, and stores the rest. A config
    /// without a client secret keeps the stored one (the renderer never sees it to send back).
    pub fn set_sso(&self, core: &Core, org_id: &str, mut config: SsoConfig) -> IpcResult<()> {
        config.validate_schema()?;
        let errors = config.validation_errors();
        if !errors.is_empty() {
            return Err(IpcError::invalid(errors.join(" ")));
        }
        let key = sso_secret_key(org_id);
        match config.oidc.as_mut() {
            Some(oidc) => {
                if let Some(secret) = oidc.client_secret.take().filter(|s| !s.is_empty()) {
                    core.secrets.set(&key, &secret).map_err(|e| {
                        log::error!("SSO client secret not stored: {e}");
                        IpcError::internal("The SSO client secret could not be stored.")
                    })?;
                }
            }
            None => {
                let _ = core.secrets.delete(&key);
            }
        }
        let mut state = self.state.lock();
        state.sso.insert(org_id.to_string(), config);
        self.persist(&state);
        Ok(())
    }

    // -------------------------------------------------------------- SCIM

    fn membership(org_id: &str, user: &ScimUser) -> ProjectMembership {
        ProjectMembership {
            user_id: user.id.clone(),
            project_id: SCIM_DEFAULT_PROJECT.into(),
            org_id: org_id.into(),
            role: if user.roles.iter().any(|r| r == "admin") { "admin".into() } else { "developer".into() },
            status: if user.active { "active".into() } else { "suspended".into() },
            joined_at: now_ms(),
        }
    }

    pub fn scim(&self, core: &Core, authz: &AuthzState, org_id: &str, resource_type: &str, action: &str, id: &str, payload: Option<&Value>) -> ScimResponse {
        let key = format!("{org_id}:{id}");
        let mut state = self.state.lock();
        let response = match (resource_type, action) {
            ("Users", "create") => match ScimUser::from_payload(payload) {
                Err(e) => ScimResponse::err(400, e),
                Ok(user) => {
                    let key = format!("{org_id}:{}", user.id);
                    if state.scim_users.contains_key(&key) {
                        ScimResponse::err(409, format!("User with id \"{}\" already exists in organization.", user.id))
                    } else {
                        authz::set_membership(core, authz, Self::membership(org_id, &user));
                        state.scim_users.insert(key, user.clone());
                        ScimResponse::ok(201, user)
                    }
                }
            },
            ("Users", "get") => match state.scim_users.get(&key) {
                Some(u) => ScimResponse::ok(200, u),
                None => ScimResponse::err(404, format!("User \"{id}\" not found.")),
            },
            ("Users", "update") => {
                let patch: Result<ScimUserPatch, String> = serde_json::from_value(payload.cloned().unwrap_or(json!({}))).map_err(|e| format!("Invalid SCIM User payload: {e}"));
                match (patch, state.scim_users.get_mut(&key)) {
                    (_, None) => ScimResponse::err(404, format!("User \"{id}\" not found.")),
                    (Err(e), _) => ScimResponse::err(400, e),
                    (Ok(p), Some(user)) => match p.emails.as_deref().map(model::validate_emails).transpose() {
                        Err(e) => ScimResponse::err(400, e),
                        Ok(_) => {
                            if let Some(v) = p.user_name.filter(|v| !v.is_empty()) {
                                user.user_name = v;
                            }
                            if let Some(v) = p.display_name.filter(|v| !v.is_empty()) {
                                user.display_name = v;
                            }
                            if let Some(v) = p.emails {
                                user.emails = v;
                            }
                            if let Some(v) = p.roles {
                                user.roles = v;
                            }
                            if let Some(v) = p.groups {
                                user.groups = v;
                            }
                            if let Some(active) = p.active {
                                user.active = active;
                                if let Some(mut m) = authz::get_membership(core, authz, id, SCIM_DEFAULT_PROJECT) {
                                    m.status = if active { "active".into() } else { "suspended".into() };
                                    authz::set_membership(core, authz, m);
                                }
                            }
                            ScimResponse::ok(200, user.clone())
                        }
                    },
                }
            }
            ("Users", "delete") => {
                if state.scim_users.remove(&key).is_some() {
                    authz::remove_membership(core, authz, id, SCIM_DEFAULT_PROJECT);
                    ScimResponse { status_code: 204, result: None, error: None }
                } else {
                    ScimResponse::err(404, format!("User \"{id}\" not found."))
                }
            }
            ("Groups", "create") => match ScimGroup::from_payload(payload) {
                Err(e) => ScimResponse::err(400, e),
                Ok(group) => {
                    let key = format!("{org_id}:{}", group.id);
                    if state.scim_groups.contains_key(&key) {
                        ScimResponse::err(409, format!("Group \"{}\" already exists.", group.id))
                    } else {
                        state.scim_groups.insert(key, group.clone());
                        ScimResponse::ok(201, group)
                    }
                }
            },
            ("Groups", "get") => match state.scim_groups.get(&key) {
                Some(g) => ScimResponse::ok(200, g),
                None => ScimResponse::err(404, format!("Group \"{id}\" not found.")),
            },
            ("Groups", "update") => {
                let members: Result<Vec<ScimMember>, String> = serde_json::from_value(payload.and_then(|p| p.get("members")).cloned().unwrap_or(json!([])))
                    .map_err(|e| format!("Invalid SCIM Group members: {e}"));
                match (members, state.scim_groups.get_mut(&key)) {
                    (_, None) => ScimResponse::err(404, format!("Group \"{id}\" not found.")),
                    (Err(e), _) => ScimResponse::err(400, e),
                    (Ok(members), Some(group)) => {
                        group.members = members;
                        ScimResponse::ok(200, group.clone())
                    }
                }
            }
            // Idempotent like the TS (always 204), but the group is actually removed.
            ("Groups", "delete") => {
                state.scim_groups.remove(&key);
                ScimResponse { status_code: 204, result: None, error: None }
            }
            _ => ScimResponse::err(400, "Unsupported SCIM operation."),
        };
        if action != "get" && response.status_code < 300 {
            self.persist(&state);
        }
        response
    }
}

pub fn store(app: &AppHandle) -> Arc<EnterpriseStore> {
    app.state::<Arc<EnterpriseStore>>().inner().clone()
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<Core>>().inner().clone();
    let store = Arc::new(EnterpriseStore::open(core.paths.data_dir.join("enterprise")));
    // SCIM memberships are enforced from start-up, not only after the next sync.
    if let Some(authz) = app.try_state::<Arc<AuthzState>>() {
        let state = store.state.lock();
        for (key, user) in &state.scim_users {
            let org_id = key.split_once(':').map(|(o, _)| o).unwrap_or(DEFAULT_ORG_ID);
            authz::set_membership(&core, &authz, EnterpriseStore::membership(org_id, user));
        }
    }
    app.manage(store);
}

/// An organisation's policy settings (`None` when the organisation does not exist).
pub fn org_settings(app: &AppHandle, org_id: &str) -> Option<PolicySettings> {
    app.try_state::<Arc<EnterpriseStore>>()?.get_org(org_id).map(|o| o.settings)
}

/// The organisation's desktop update override, for the updater.
pub fn update_policy(app: &AppHandle, org_id: &str) -> Option<UpdatePolicy> {
    org_settings(app, org_id)?.update_policy
}

// ------------------------------------------------------------------ handlers

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OrgRequest {
    org_id: String,
}

#[derive(Serialize)]
struct OrgResponse {
    organization: Option<Organization>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdatePolicyRequest {
    org_id: String,
    settings: PolicyPatch,
}

#[derive(Serialize)]
struct UpdatePolicyResponse {
    success: bool,
    settings: PolicySettings,
}

#[derive(Serialize)]
struct TeamsResponse {
    teams: Vec<Team>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SsoResponse {
    sso_config: SsoConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateSsoRequest {
    org_id: String,
    sso_config: SsoConfig,
}

#[derive(Serialize)]
struct Success {
    success: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ScimRequest {
    org_id: String,
    resource_type: String,
    action: String,
    resource_id: Option<String>,
    payload: Option<Map<String, Value>>,
}

pub fn register(r: &mut Registry) {
    r.add("enterprise:getOrg", |ctx: Ctx, req: OrgRequest| async move {
        required("orgId", &req.org_id)?;
        Ok(OrgResponse { organization: store(&ctx.app).get_org(&req.org_id) })
    });

    r.add("enterprise:updatePolicy", |ctx: Ctx, req: UpdatePolicyRequest| async move {
        required("orgId", &req.org_id)?;
        require_permission(&ctx.core, "manage:policies", None)?;
        let sections: Vec<&str> = [
            ("updatePolicy", req.settings.update_policy.is_some()),
            ("approvedModels", req.settings.approved_models.is_some()),
            ("approvedTools", req.settings.approved_tools.is_some()),
            ("deploymentPolicy", req.settings.deployment_policy.is_some()),
            ("concurrencyPolicy", req.settings.concurrency_policy.is_some()),
            ("dataGovernance", req.settings.data_governance.is_some()),
        ]
        .into_iter()
        .filter_map(|(name, present)| present.then_some(name))
        .collect();
        let settings = store(&ctx.app).update_policy(&req.org_id, req.settings)?;
        audit_app_event(&ctx.core, "policy", "enterprise.policy_updated", "success", Some((&req.org_id, "organization")), json!({ "sections": sections }));
        Ok(UpdatePolicyResponse { success: true, settings })
    });

    r.add("enterprise:listTeams", |ctx: Ctx, req: OrgRequest| async move {
        required("orgId", &req.org_id)?;
        Ok(TeamsResponse { teams: store(&ctx.app).list_teams(&req.org_id) })
    });

    r.add("enterprise:getSsoConfig", |ctx: Ctx, req: OrgRequest| async move {
        required("orgId", &req.org_id)?;
        Ok(SsoResponse { sso_config: store(&ctx.app).get_sso(&req.org_id) })
    });

    r.add("enterprise:updateSsoConfig", |ctx: Ctx, req: UpdateSsoRequest| async move {
        required("orgId", &req.org_id)?;
        require_permission(&ctx.core, "manage:project_settings", None)?;
        let meta = json!({
            "providerType": req.sso_config.provider_type,
            "enforceSso": req.sso_config.enforce_sso,
            "allowedDomainCount": req.sso_config.allowed_domains.len(),
        });
        store(&ctx.app).set_sso(&ctx.core, &req.org_id, req.sso_config)?;
        audit_app_event(&ctx.core, "auth", "enterprise.sso_updated", "success", Some((&req.org_id, "organization")), meta);
        Ok(Success { success: true })
    });

    r.add("enterprise:scimSync", |ctx: Ctx, req: ScimRequest| async move {
        required("orgId", &req.org_id)?;
        one_of("resourceType", &req.resource_type, &["Users", "Groups"])?;
        one_of("action", &req.action, &["create", "update", "delete", "get"])?;
        require_permission(&ctx.core, "manage:members", None)?;
        let payload = req.payload.map(Value::Object);
        let id = req.resource_id.unwrap_or_default();
        let authz = authz::state(&ctx.app);
        let response = store(&ctx.app).scim(&ctx.core, &authz, &req.org_id, &req.resource_type, &req.action, &id, payload.as_ref());
        if req.action != "get" {
            let resource = payload.as_ref().and_then(|p| p.get("id")).and_then(Value::as_str).map(str::to_string).unwrap_or(id);
            audit_app_event(
                &ctx.core,
                "auth",
                &format!("enterprise.scim.{}.{}", req.resource_type.to_lowercase(), req.action),
                if response.status_code < 400 { "success" } else { "failure" },
                Some((&resource, "scim_resource")),
                json!({ "orgId": req.org_id, "statusCode": response.status_code }),
            );
        }
        Ok(response)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::authz::tests::core;

    fn user(id: &str, active: bool, roles: &[&str]) -> Value {
        json!({ "id": id, "userName": id, "displayName": "U", "emails": [{ "value": format!("{id}@corp.example"), "primary": true }], "active": active, "roles": roles })
    }

    #[test]
    fn policy_updates_validate_replace_sections_and_persist() {
        let dir = std::env::temp_dir().join(format!("conflux-ent-{}", uuid::Uuid::new_v4()));
        let s = EnterpriseStore::open(dir.clone());
        let org = s.get_org(DEFAULT_ORG_ID).unwrap();
        assert_eq!(org.settings.approved_models.max_context_tokens, 200_000);
        let json = serde_json::to_value(&org).unwrap();
        assert!(json["settings"].get("updatePolicy").is_none());
        assert_eq!(json["settings"]["approvedTools"]["blockedShellCommands"][0], "rm -rf /");

        let patch: PolicyPatch = serde_json::from_value(json!({ "approvedModels": { "allowedModels": ["claude-x"] }, "updatePolicy": { "enforcedMode": "manual" } })).unwrap();
        let settings = s.update_policy(DEFAULT_ORG_ID, patch).unwrap();
        assert_eq!(settings.approved_models.allowed_models, ["claude-x"]);
        assert_eq!(settings.approved_models.allowed_providers.len(), 4, "zod fills section defaults");
        assert_eq!(settings.update_policy.unwrap().enforced_mode.as_deref(), Some("manual"));

        let bad: PolicyPatch = serde_json::from_value(json!({ "concurrencyPolicy": { "maxConcurrentAgentsPerUser": 0 } })).unwrap();
        assert_eq!(s.update_policy(DEFAULT_ORG_ID, bad).unwrap_err().code, "INVALID_PAYLOAD");
        let bad_channels: PolicyPatch = serde_json::from_value(json!({ "updatePolicy": { "allowedChannels": [] } })).unwrap();
        assert_eq!(s.update_policy(DEFAULT_ORG_ID, bad_channels).unwrap_err().code, "INVALID_PAYLOAD");
        assert_eq!(s.update_policy("nope", PolicyPatch::default()).unwrap_err().code, "NOT_FOUND");

        let reopened = EnterpriseStore::open(dir.clone());
        assert_eq!(reopened.get_org(DEFAULT_ORG_ID).unwrap().settings.approved_models.allowed_models, ["claude-x"]);
        assert_eq!(reopened.list_teams(DEFAULT_ORG_ID).len(), 1);
        assert!(reopened.list_teams("other").is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The in-process cases `tests/enterprise.e2e.spec.ts` asserted against the Electron
    /// `orgService` + `enterprisePolicyService` (TASK-ENT-008..011): the spec's organisation
    /// settings, stored through the org store, then checked with the Rust policy engine.
    #[test]
    fn enterprise_spec_policy_cases() {
        let s = EnterpriseStore::ephemeral();
        let patch: PolicyPatch = serde_json::from_value(json!({
            "approvedModels": {
                "allowedProviders": ["anthropic", "ollama"],
                "allowedModels": ["claude-3-7-sonnet"],
                "blockUnapproved": true,
                "requireLocalForConfidential": true,
                "maxContextTokens": 200000,
            },
            "approvedTools": {
                "allowedMcpServers": ["github"],
                "blockedShellCommands": ["rm -rf /", "mkfs"],
                "autoApproveSafeTools": true,
            },
            "deploymentPolicy": { "requireApprovalForProduction": true, "minReviewers": 1, "allowedBranches": ["main"] },
            "concurrencyPolicy": { "maxConcurrentAgentsPerUser": 2, "maxConcurrentAgentsPerOrg": 10, "queueTimeoutMs": 30000 },
        }))
        .unwrap();
        s.update_policy(DEFAULT_ORG_ID, patch).unwrap();
        let settings = s.get_org(DEFAULT_ORG_ID).unwrap().settings;

        // Model policy (TASK-ENT-008).
        assert!(policy::is_model_allowed(&settings.approved_models, "anthropic", "claude-3-7-sonnet", false).allowed);
        assert!(!policy::is_model_allowed(&settings.approved_models, "openai", "gpt-4o", false).allowed);
        // Tool and MCP policy (TASK-ENT-009).
        assert!(!policy::is_tool_allowed(&settings.approved_tools, "rm -rf /etc", None).allowed);
        assert!(policy::is_tool_allowed(&settings.approved_tools, "git_commit", Some("github")).allowed);
        // Deployment policy (TASK-ENT-010).
        assert!(!policy::can_deploy(&settings.deployment_policy, "production", "feature/bad", 1).allowed);
        assert!(policy::can_deploy(&settings.deployment_policy, "production", "main", 1).allowed);
        // Agent concurrency quota (TASK-ENT-011): (active agents of the user, agents in the org).
        assert!(!policy::can_spawn_agent(&settings.concurrency_policy, 2, 2).allowed);
        assert!(policy::can_spawn_agent(&settings.concurrency_policy, 1, 2).allowed);
    }

    #[test]
    fn sso_secret_goes_to_the_secret_store_only() {
        let core = core();
        let s = EnterpriseStore::ephemeral();
        let cfg: SsoConfig = serde_json::from_value(json!({
            "providerType": "oidc",
            "enforceSso": true,
            "allowedDomains": ["corp.example"],
            "oidc": { "issuerUrl": "https://idp.corp.example", "clientId": "conflux", "clientSecret": "s3cr3t-value" },
        }))
        .unwrap();
        s.set_sso(&core, "org-a", cfg.clone()).unwrap();
        assert_eq!(core.secrets.get(&sso_secret_key("org-a")).as_deref(), Some("s3cr3t-value"));
        let stored = s.get_sso("org-a");
        let json = serde_json::to_string(&stored).unwrap();
        assert!(!json.contains("s3cr3t") && !json.contains("clientSecret"));
        assert_eq!(serde_json::to_value(&stored).unwrap()["oidc"]["scopes"], json!(["openid", "profile", "email"]));

        // A config sent back without the secret keeps it.
        let mut resent = cfg.clone();
        resent.oidc.as_mut().unwrap().client_secret = None;
        s.set_sso(&core, "org-a", resent).unwrap();
        assert!(core.secrets.has(&sso_secret_key("org-a")));

        let incomplete: SsoConfig = serde_json::from_value(json!({ "providerType": "saml", "enforceSso": true })).unwrap();
        assert_eq!(s.set_sso(&core, "org-a", incomplete).unwrap_err().code, "INVALID_PAYLOAD");
        let bad_url: SsoConfig = serde_json::from_value(json!({ "providerType": "oidc", "oidc": { "issuerUrl": "not a url", "clientId": "x" } })).unwrap();
        assert_eq!(s.set_sso(&core, "org-a", bad_url).unwrap_err().code, "INVALID_PAYLOAD");
        s.set_sso(&core, "org-a", SsoConfig::default()).unwrap();
        assert!(!core.secrets.has(&sso_secret_key("org-a")));
        assert_eq!(serde_json::to_value(s.get_sso("org-b")).unwrap(), json!({ "providerType": "none", "enforceSso": false, "allowedDomains": [] }));
    }

    #[test]
    fn scim_provisioning_drives_memberships() {
        let core = core();
        let authz = AuthzState::default();
        let s = EnterpriseStore::ephemeral();
        let created = s.scim(&core, &authz, "org-a", "Users", "create", "", Some(&user("u1", true, &["admin"])));
        assert_eq!(created.status_code, 201);
        assert_eq!(created.result.as_ref().unwrap()["userName"], "u1");
        let m = core.memberships.read().get(&("u1".into(), SCIM_DEFAULT_PROJECT.into())).cloned().unwrap();
        assert_eq!((m.role.as_str(), m.status.as_str()), ("admin", "active"));
        assert_eq!(s.scim(&core, &authz, "org-a", "Users", "create", "", Some(&user("u1", true, &[]))).status_code, 409);

        let updated = s.scim(&core, &authz, "org-a", "Users", "update", "u1", Some(&json!({ "active": false })));
        assert_eq!(updated.status_code, 200);
        assert_eq!(core.memberships.read().get(&("u1".into(), SCIM_DEFAULT_PROJECT.into())).unwrap().status, "suspended");
        assert_eq!(s.scim(&core, &authz, "org-a", "Users", "get", "u1", None).result.unwrap()["active"], false);
        assert_eq!(s.scim(&core, &authz, "org-b", "Users", "get", "u1", None).status_code, 404, "users are per organisation");

        let bad = s.scim(&core, &authz, "org-a", "Users", "create", "", Some(&json!({ "id": "u2", "userName": "u2", "displayName": "U", "emails": [{ "value": "nope", "primary": true }], "active": true })));
        assert_eq!(bad.status_code, 400);
        assert_eq!(s.scim(&core, &authz, "org-a", "Users", "create", "", None).status_code, 400);

        assert_eq!(s.scim(&core, &authz, "org-a", "Users", "delete", "u1", None).status_code, 204);
        assert!(core.memberships.read().get(&("u1".into(), SCIM_DEFAULT_PROJECT.into())).is_none());
        assert_eq!(s.scim(&core, &authz, "org-a", "Users", "delete", "u1", None).status_code, 404);

        let g = json!({ "id": "g1", "displayName": "Eng", "members": [] });
        assert_eq!(s.scim(&core, &authz, "org-a", "Groups", "create", "", Some(&g)).status_code, 201);
        let upd = s.scim(&core, &authz, "org-a", "Groups", "update", "g1", Some(&json!({ "members": [{ "value": "u9" }] })));
        assert_eq!(upd.result.unwrap()["members"][0]["value"], "u9");
        assert_eq!(s.scim(&core, &authz, "org-a", "Groups", "delete", "g1", None).status_code, 204);
        assert_eq!(s.scim(&core, &authz, "org-a", "Groups", "get", "g1", None).status_code, 404);
        let json = serde_json::to_value(s.scim(&core, &authz, "org-a", "Groups", "get", "g1", None)).unwrap();
        assert!(json.get("result").is_none() && json["statusCode"] == 404);
    }
}
