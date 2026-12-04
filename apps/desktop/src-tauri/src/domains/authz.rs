//! `authz:*` channels (port of `ipc/handlers/authzHandlers.ts`, `authz/membershipService.ts`,
//! `authz/resourceAuthorizer.ts`, `authz/tenantIsolation.ts`).
//!
//! Memberships live in `Core.memberships` (the map `ipc::policy::check` reads), so a
//! membership set here is enforced on every bridge call at once. The organisation and join
//! time that `projectMembershipSchema` also carries are kept alongside in [`AuthzState`].
//!
//! Service API:
//! - [`set_membership`] / [`remove_membership`] / [`validate_membership`] / [`list_memberships`],
//! - [`check_resource_access`] (branch protection, sensitive files, secrets, deployments, …),
//! - [`require_permission`] — the desktop RBAC check for org-level actions that are not
//!   project-scoped (used by the security and enterprise domains),
//! - [`TenantIsolationGuard::validate_boundary`] (cross-organisation denial + violation log).

use std::collections::HashMap;
use std::sync::Arc;

use once_cell::sync::Lazy;
use parking_lot::{Mutex, RwLock};
use regex::Regex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::checks::{one_of, required};
use crate::db::now_ms;
use crate::error::{IpcError, IpcResult};
use crate::ipc::policy::{has_permission, role_rank, ROLES};
use crate::ipc::{Ctx, Registry};
use crate::state::{Core, Membership};

pub const PERMISSIONS: [&str; 18] = [
    "read:workspace",
    "read:files",
    "read:git",
    "read:issues",
    "read:audit",
    "write:files",
    "write:branches",
    "run:agent",
    "execute:terminal",
    "review:changes",
    "approve:permissions",
    "merge:branches",
    "manage:toolchain",
    "manage:policies",
    "manage:deployments",
    "manage:members",
    "manage:project_settings",
    "manage:credentials",
];
pub const MEMBERSHIP_STATUSES: [&str; 3] = ["active", "suspended", "invited"];
pub const RESOURCE_TYPES: [&str; 8] = ["workspace", "file", "branch", "agent", "terminal", "secret", "policy", "deployment"];
pub const RESOURCE_ACTIONS: [&str; 6] = ["read", "write", "execute", "delete", "approve", "admin"];

/// Mirrors `projectMembershipSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMembership {
    pub user_id: String,
    pub project_id: String,
    pub org_id: String,
    pub role: String,
    pub status: String,
    pub joined_at: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MembershipValidation {
    pub is_member: bool,
    pub role: Option<String>,
    pub status: Option<String>,
    pub allowed: bool,
    pub reason: String,
}

/// Organisation + join time per (user, project); role and status live in `Core.memberships`.
#[derive(Default)]
pub struct AuthzState {
    meta: RwLock<HashMap<(String, String), (String, i64)>>,
    pub tenants: TenantIsolationGuard,
}

pub fn state(app: &AppHandle) -> Arc<AuthzState> {
    app.state::<Arc<AuthzState>>().inner().clone()
}

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(AuthzState::default()));
}

pub fn has_role(role: &str, min_role: &str) -> bool {
    role_rank(role) >= role_rank(min_role)
}

pub fn set_membership(core: &Core, authz: &AuthzState, m: ProjectMembership) {
    let key = (m.user_id.clone(), m.project_id.clone());
    authz.meta.write().insert(key.clone(), (m.org_id, m.joined_at));
    core.memberships.write().insert(key, Membership { role: m.role, status: m.status });
}

pub fn remove_membership(core: &Core, authz: &AuthzState, user_id: &str, project_id: &str) -> bool {
    let key = (user_id.to_string(), project_id.to_string());
    authz.meta.write().remove(&key);
    core.memberships.write().remove(&key).is_some()
}

pub fn get_membership(core: &Core, authz: &AuthzState, user_id: &str, project_id: &str) -> Option<ProjectMembership> {
    let key = (user_id.to_string(), project_id.to_string());
    let m = core.memberships.read().get(&key).cloned()?;
    let (org_id, joined_at) = authz.meta.read().get(&key).cloned().unwrap_or_else(|| (core.policy_session.read().org_id.clone(), 0));
    Some(ProjectMembership { user_id: key.0, project_id: key.1, org_id, role: m.role, status: m.status, joined_at })
}

pub fn validate_membership(core: &Core, user_id: &str, project_id: &str) -> MembershipValidation {
    let found = core.memberships.read().get(&(user_id.to_string(), project_id.to_string())).cloned();
    let Some(m) = found else {
        return MembershipValidation {
            is_member: false,
            role: None,
            status: None,
            allowed: false,
            reason: format!("User {user_id} is not a member of project {project_id}."),
        };
    };
    let (allowed, reason) = match m.status.as_str() {
        "suspended" => (false, format!("User {user_id} membership in project {project_id} is suspended.")),
        "invited" => (false, format!("User {user_id} invitation for project {project_id} has not been accepted.")),
        "active" => (true, format!("User {user_id} has active {} role in project {project_id}.", m.role)),
        other => (false, format!("User {user_id} membership in project {project_id} is {other}.")),
    };
    MembershipValidation { is_member: true, role: Some(m.role), status: Some(m.status), allowed, reason }
}

/// Every membership of `user_id` (optionally within one organisation), sorted by project.
pub fn list_memberships(core: &Core, authz: &AuthzState, user_id: &str, org_id: Option<&str>) -> Vec<ProjectMembership> {
    let projects: Vec<String> = core.memberships.read().keys().filter(|(u, _)| u == user_id).map(|(_, p)| p.clone()).collect();
    let mut out: Vec<ProjectMembership> = projects
        .iter()
        .filter_map(|p| get_membership(core, authz, user_id, p))
        .filter(|m| org_id.is_none_or(|o| m.org_id == o))
        .collect();
    out.sort_by(|a, b| a.project_id.cmp(&b.project_id));
    out
}

/// Org-level RBAC check for privileged actions that are not project-scoped (credentials,
/// enterprise policy, SSO, SCIM): the session's role for `scope` when given, else its default.
pub fn require_permission(core: &Core, permission: &str, scope: Option<&str>) -> IpcResult<()> {
    let session = core.policy_session.read().clone();
    if !session.enforcement_enabled {
        return Ok(());
    }
    let mut role = session.default_role.clone();
    if let Some(scope) = scope {
        if let Some(m) = core.memberships.read().get(&(session.user_id.clone(), scope.to_string())) {
            if m.status != "active" {
                return Err(IpcError::unauthorized(format!("User membership in project {scope} is {}.", m.status)));
            }
            role = m.role.clone();
        }
    }
    if !has_permission(&role, permission) {
        return Err(IpcError::unauthorized(format!("This action requires permission \"{permission}\"; user has role \"{role}\".")));
    }
    Ok(())
}

// ------------------------------------------------------------------ resource authorizer

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceAccess {
    pub allowed: bool,
    pub reason: String,
    pub is_protected: bool,
}

struct ProtectionRule {
    pattern: Regex,
    min_role: &'static str,
    description: &'static str,
}

fn rules(list: &[(&str, &'static str, &'static str)]) -> Vec<ProtectionRule> {
    list.iter().map(|(p, min_role, description)| ProtectionRule { pattern: Regex::new(p).expect("valid regex"), min_role, description }).collect()
}

static BRANCH_RULES: Lazy<Vec<ProtectionRule>> = Lazy::new(|| {
    rules(&[
        (r"(?i)^(main|master)$", "reviewer", "Default trunk branch"),
        (r"(?i)^release/.*$", "maintainer", "Release candidate branch"),
        (r"(?i)^prod(uction)?$", "admin", "Production branch"),
    ])
});

static FILE_RULES: Lazy<Vec<ProtectionRule>> = Lazy::new(|| {
    rules(&[
        (r"(?i)(^|/)\.env(\.[a-zA-Z0-9_-]+)?$", "admin", "Environment secrets file"),
        (r"(?i)\.(pem|key|pkcs12|pfx)$", "admin", "Cryptographic private key"),
        (r"(?i)(^|/)(credentials|secrets)\.json$", "admin", "Service credentials JSON"),
    ])
});

fn access(allowed: bool, is_protected: bool, reason: impl Into<String>) -> ResourceAccess {
    ResourceAccess { allowed, is_protected, reason: reason.into() }
}

pub fn check_branch_access(branch: &str, role: &str, action: &str) -> ResourceAccess {
    if action == "read" {
        return access(true, false, "Branch read permitted.");
    }
    if let Some(rule) = BRANCH_RULES.iter().find(|r| r.pattern.is_match(branch)) {
        let allowed = has_role(role, rule.min_role);
        let reason = if allowed {
            format!("Action {action} permitted on protected branch \"{branch}\" for role {role}.")
        } else {
            format!("Protected branch \"{branch}\" ({}) requires role \"{}\", but user has \"{role}\".", rule.description, rule.min_role)
        };
        return access(allowed, true, reason);
    }
    let allowed = has_role(role, "developer");
    access(allowed, false, if allowed { format!("Branch \"{branch}\" modification permitted for developer.") } else { "Branch write requires developer role.".into() })
}

pub fn check_file_access(path: &str, role: &str, action: &str) -> ResourceAccess {
    // Windows separators match the same rules as `/` (the TS only knew `/`).
    let normalized = path.replace('\\', "/");
    if let Some(rule) = FILE_RULES.iter().find(|r| r.pattern.is_match(&normalized)) {
        let allowed = has_role(role, rule.min_role);
        let reason = if allowed {
            format!("Access to protected file \"{path}\" permitted for role {role}.")
        } else {
            format!("File \"{path}\" ({}) requires role \"{}\", but user has \"{role}\".", rule.description, rule.min_role)
        };
        return access(allowed, true, reason);
    }
    if action == "read" {
        return access(true, false, "File read permitted.");
    }
    let allowed = has_role(role, "developer");
    access(allowed, false, if allowed { "Standard file write permitted for developer." } else { "File write requires developer role." })
}

pub fn check_resource_access(resource_type: &str, resource_id: &str, role: &str, action: &str) -> ResourceAccess {
    let gate = |min: &str, protected: bool, ok: &str, denied: &str| {
        let allowed = has_role(role, min);
        access(allowed, protected, if allowed { ok } else { denied })
    };
    match resource_type {
        "branch" => check_branch_access(resource_id, role, action),
        "file" => check_file_access(resource_id, role, action),
        "secret" => gate("admin", true, "Secret access permitted.", "Secret access requires admin role."),
        "deployment" => gate("maintainer", true, "Deployment execution permitted.", "Deployment requires maintainer role."),
        "terminal" => gate("developer", false, "Terminal execution permitted.", "Terminal requires developer role."),
        "agent" => gate("developer", false, "Agent execution permitted.", "Agent execution requires developer role."),
        "policy" => gate("maintainer", true, "Policy management permitted.", "Policy management requires maintainer role."),
        "workspace" => access(action == "read" || has_role(role, "maintainer"), false, "Workspace access evaluated."),
        other => access(false, false, format!("Unknown resource type: {other}")),
    }
}

// ------------------------------------------------------------------ tenant isolation

#[derive(Debug, Clone, PartialEq)]
pub struct TenantViolation {
    pub timestamp: i64,
    pub subject_org_id: String,
    pub target_org_id: String,
    pub user_id: Option<String>,
    pub action: Option<String>,
    pub resource_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct BoundaryCheck {
    pub allowed: bool,
    pub reason: String,
    pub violation_logged: bool,
}

const MAX_VIOLATIONS: usize = 1000;

/// Organisation boundary guard: cross-tenant operations are denied and recorded.
#[derive(Default)]
pub struct TenantIsolationGuard {
    violations: Mutex<Vec<TenantViolation>>,
}

impl TenantIsolationGuard {
    pub fn validate_boundary(&self, subject_org_id: &str, target_org_id: &str, user_id: Option<&str>, action: Option<&str>, resource_id: Option<&str>) -> BoundaryCheck {
        if subject_org_id == target_org_id {
            return BoundaryCheck { allowed: true, reason: "Tenant boundary verified.".into(), violation_logged: false };
        }
        log::warn!(
            "[security] cross-tenant boundary violation blocked: org {subject_org_id} attempted access to org {target_org_id} (action: {})",
            action.unwrap_or("unknown")
        );
        let mut v = self.violations.lock();
        if v.len() >= MAX_VIOLATIONS {
            v.remove(0);
        }
        v.push(TenantViolation {
            timestamp: now_ms(),
            subject_org_id: subject_org_id.into(),
            target_org_id: target_org_id.into(),
            user_id: user_id.map(Into::into),
            action: action.map(Into::into),
            resource_id: resource_id.map(Into::into),
        });
        BoundaryCheck {
            allowed: false,
            reason: format!(
                "Access denied: cross-tenant operation between organization \"{subject_org_id}\" and organization \"{target_org_id}\" is strictly prohibited."
            ),
            violation_logged: true,
        }
    }

    pub fn violations(&self) -> Vec<TenantViolation> {
        self.violations.lock().clone()
    }
}

// ------------------------------------------------------------------ server policy (RBAC + ABAC)

/// Outcome of [`evaluate_server_policy`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PolicyDecision {
    Allow,
    Deny,
    RequireApproval,
}

/// The authenticated caller (`AuthContext` in `@conflux/ipc`).
#[derive(Debug, Clone)]
pub struct AuthSubject {
    pub user_id: String,
    pub org_id: String,
    pub role: String,
    pub is_org_admin: bool,
    /// `"trusted" | "unverified" | "compromised"`.
    pub device_trust: String,
}

#[derive(Debug, Clone, Default)]
pub struct PolicyRequest<'a> {
    pub target_org_id: &'a str,
    pub project_id: &'a str,
    pub permission: Option<&'a str>,
    pub resource_type: Option<&'a str>,
    pub resource_id: Option<&'a str>,
    pub action: Option<&'a str>,
    /// 0..=100.
    pub risk_score: Option<u8>,
}

/// Risk at or above this needs a human approval even when every rule allows the operation.
pub const APPROVAL_RISK_THRESHOLD: u8 = 80;
/// Unverified devices may not run operations riskier than this.
const UNVERIFIED_MAX_RISK: u8 = 50;

/// Combined RBAC + ABAC decision (TASK-AUTHZ-005, security.md "Server-side policy"; port of
/// `authz/serverPolicyEnforcer.ts`). Rules, in order, first match wins:
/// 1. a compromised device is denied;
/// 2. a cross-organisation operation is denied and recorded (org admins are exempt);
/// 3. an unverified device may not delete, administer, or exceed risk 50;
/// 4. the role must grant `permission`;
/// 5. resource rules (protected branches, sensitive files, secrets, …) must allow `action`;
/// 6. risk ≥ 80 requires approval; otherwise allow.
pub fn evaluate_server_policy(guard: &TenantIsolationGuard, subject: &AuthSubject, req: &PolicyRequest<'_>) -> (PolicyDecision, String) {
    if subject.device_trust == "compromised" {
        return (PolicyDecision::Deny, "Access denied: client device is flagged as compromised.".into());
    }
    if !subject.is_org_admin {
        let boundary = guard.validate_boundary(&subject.org_id, req.target_org_id, Some(&subject.user_id), req.permission.or(req.action), req.resource_id);
        if !boundary.allowed {
            return (PolicyDecision::Deny, boundary.reason);
        }
    }
    let risk = req.risk_score.unwrap_or(0);
    if subject.device_trust == "unverified" && (matches!(req.action, Some("delete" | "admin")) || risk > UNVERIFIED_MAX_RISK) {
        return (PolicyDecision::Deny, "Access denied: unverified device cannot perform high-risk or administrative actions.".into());
    }
    if let Some(permission) = req.permission {
        if !has_permission(&subject.role, permission) {
            return (PolicyDecision::Deny, format!("Role \"{}\" does not have required permission \"{permission}\".", subject.role));
        }
    }
    if let (Some(resource_type), Some(resource_id), Some(action)) = (req.resource_type, req.resource_id, req.action) {
        let access = check_resource_access(resource_type, resource_id, &subject.role, action);
        if !access.allowed {
            return (PolicyDecision::Deny, access.reason);
        }
    }
    if risk >= APPROVAL_RISK_THRESHOLD {
        return (
            PolicyDecision::RequireApproval,
            format!("Operation risk score ({risk}) exceeds safe automatic execution threshold ({APPROVAL_RISK_THRESHOLD}). High-risk approval required."),
        );
    }
    (PolicyDecision::Allow, "Operation authorized by RBAC and ABAC policy rules.".into())
}

// ------------------------------------------------------------------ handlers

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckPermissionRequest {
    user_id: String,
    project_id: String,
    permission: String,
}

#[derive(Debug, Serialize)]
struct CheckPermissionResponse {
    allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    role: Option<String>,
    reason: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListMembershipsRequest {
    user_id: String,
    org_id: Option<String>,
}

#[derive(Serialize)]
struct ListMembershipsResponse {
    memberships: Vec<ProjectMembership>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CheckResourceRequest {
    user_id: String,
    project_id: String,
    resource_type: String,
    resource_id: String,
    action: String,
}

fn check_permission(core: &Core, req: &CheckPermissionRequest) -> IpcResult<CheckPermissionResponse> {
    required("userId", &req.user_id)?;
    required("projectId", &req.project_id)?;
    one_of("permission", &req.permission, &PERMISSIONS)?;
    let m = validate_membership(core, &req.user_id, &req.project_id);
    let (true, Some(role)) = (m.allowed, m.role) else {
        return Ok(CheckPermissionResponse { allowed: false, role: None, reason: m.reason });
    };
    // Roles outside the enum would break `userRoleSchema`; they grant nothing.
    let role = ROLES.contains(&role.as_str()).then_some(role);
    let allowed = role.as_deref().is_some_and(|r| has_permission(r, &req.permission));
    let shown = role.clone().unwrap_or_else(|| "unknown".into());
    let reason = if allowed {
        format!("Permission \"{}\" granted for role \"{shown}\".", req.permission)
    } else {
        format!("Role \"{shown}\" lacks permission \"{}\".", req.permission)
    };
    Ok(CheckPermissionResponse { allowed, role, reason })
}

fn check_resource(core: &Core, req: &CheckResourceRequest) -> IpcResult<ResourceAccess> {
    required("userId", &req.user_id)?;
    required("projectId", &req.project_id)?;
    required("resourceId", &req.resource_id)?;
    one_of("resourceType", &req.resource_type, &RESOURCE_TYPES)?;
    one_of("action", &req.action, &RESOURCE_ACTIONS)?;
    let m = validate_membership(core, &req.user_id, &req.project_id);
    // A suspended or invited member is denied outright. (The TS fell back to the session's
    // default role here, which let a suspended member act as the local owner.)
    if m.is_member && !m.allowed {
        return Ok(ResourceAccess { allowed: false, is_protected: false, reason: m.reason });
    }
    let role = m.role.filter(|_| m.allowed).unwrap_or_else(|| core.policy_session.read().default_role.clone());
    Ok(check_resource_access(&req.resource_type, &req.resource_id, &role, &req.action))
}

pub fn register(r: &mut Registry) {
    r.add("authz:checkPermission", |ctx: Ctx, req: CheckPermissionRequest| async move { check_permission(&ctx.core, &req) });

    r.add("authz:listMemberships", |ctx: Ctx, req: ListMembershipsRequest| async move {
        required("userId", &req.user_id)?;
        if req.org_id.as_deref() == Some("") {
            return Err(IpcError::invalid("orgId must not be empty."));
        }
        let memberships = list_memberships(&ctx.core, &state(&ctx.app), &req.user_id, req.org_id.as_deref());
        Ok(ListMembershipsResponse { memberships })
    });

    r.add("authz:checkResourceAccess", |ctx: Ctx, req: CheckResourceRequest| async move { check_resource(&ctx.core, &req) });
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::db::Db;
    use crate::state::{Paths, PolicySession};

    pub(crate) fn core() -> Core {
        let dir = std::env::temp_dir().join(format!("conflux-authz-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Core {
            paths: Paths { db_file: dir.join("db.sqlite"), logs_dir: dir.join("logs"), data_dir: dir.clone() },
            db: Db::memory().unwrap(),
            version: "0.0.0-test".into(),
            crash: crate::domains::app::CrashMarker::initialize(&dir),
            policy_session: RwLock::new(PolicySession::default()),
            memberships: RwLock::new(Default::default()),
            workspace: Default::default(),
            secrets: crate::services::secrets::SecretStore::ephemeral(),
            file_changes: tokio::sync::broadcast::channel(4).0,
            workspace_opened: tokio::sync::broadcast::channel(4).0,
        }
    }

    fn member(user: &str, project: &str, role: &str, status: &str) -> ProjectMembership {
        ProjectMembership { user_id: user.into(), project_id: project.into(), org_id: "org-a".into(), role: role.into(), status: status.into(), joined_at: 5 }
    }

    #[test]
    fn memberships_drive_the_ipc_policy_map() {
        let core = core();
        let authz = AuthzState::default();
        set_membership(&core, &authz, member("u1", "p1", "developer", "active"));
        set_membership(&core, &authz, member("u1", "p2", "admin", "suspended"));
        assert_eq!(core.memberships.read().get(&("u1".into(), "p1".into())).unwrap().role, "developer");

        let v = validate_membership(&core, "u1", "p1");
        assert!(v.allowed && v.role.as_deref() == Some("developer"));
        let s = validate_membership(&core, "u1", "p2");
        assert!(!s.allowed && s.reason.contains("suspended"));
        assert!(!validate_membership(&core, "u2", "p1").is_member);

        let all = list_memberships(&core, &authz, "u1", None);
        assert_eq!(all.iter().map(|m| m.project_id.as_str()).collect::<Vec<_>>(), ["p1", "p2"]);
        assert_eq!(all[0].org_id, "org-a");
        assert!(list_memberships(&core, &authz, "u1", Some("org-b")).is_empty());
        let json = serde_json::to_value(&all[0]).unwrap();
        assert_eq!(json["joinedAt"], 5);
        assert!(remove_membership(&core, &authz, "u1", "p1"));
        assert!(core.memberships.read().get(&("u1".into(), "p1".into())).is_none());
    }

    #[test]
    fn check_permission_follows_the_role_tiers() {
        let core = core();
        let authz = AuthzState::default();
        set_membership(&core, &authz, member("u1", "p1", "reviewer", "active"));
        let req = |permission: &str| CheckPermissionRequest { user_id: "u1".into(), project_id: "p1".into(), permission: permission.into() };
        let ok = check_permission(&core, &req("approve:permissions")).unwrap();
        assert!(ok.allowed && ok.role.as_deref() == Some("reviewer"));
        let denied = check_permission(&core, &req("manage:policies")).unwrap();
        assert!(!denied.allowed && denied.reason.contains("lacks"));
        assert_eq!(check_permission(&core, &req("made:up")).unwrap_err().code, "INVALID_PAYLOAD");
        let none = check_permission(&core, &CheckPermissionRequest { user_id: "x".into(), ..req("read:files") }).unwrap();
        assert!(!none.allowed && none.role.is_none());
    }

    #[test]
    fn resource_rules_protect_branches_files_and_secrets() {
        assert!(check_resource_access("branch", "main", "member", "read").allowed);
        let main = check_resource_access("branch", "main", "developer", "write");
        assert!(!main.allowed && main.is_protected);
        assert!(check_resource_access("branch", "main", "reviewer", "write").allowed);
        assert!(!check_resource_access("branch", "release/1.2", "reviewer", "write").allowed);
        assert!(!check_resource_access("branch", "production", "maintainer", "delete").allowed);
        assert!(check_resource_access("branch", "feature/x", "developer", "write").allowed);
        assert!(!check_resource_access("file", "config\\.env.local", "maintainer", "read").allowed);
        assert!(check_resource_access("file", "keys/server.pem", "admin", "read").allowed);
        assert!(check_resource_access("file", "src/app.ts", "member", "read").allowed);
        assert!(!check_resource_access("file", "src/app.ts", "member", "write").allowed);
        assert!(!check_resource_access("secret", "x", "maintainer", "read").allowed);
        assert!(check_resource_access("deployment", "x", "maintainer", "execute").allowed);
        assert!(!check_resource_access("workspace", "w", "developer", "admin").allowed);
    }

    #[test]
    fn suspended_members_do_not_fall_back_to_the_default_role() {
        let core = core();
        let authz = AuthzState::default();
        set_membership(&core, &authz, member("u1", "p1", "owner", "suspended"));
        let req = CheckResourceRequest { user_id: "u1".into(), project_id: "p1".into(), resource_type: "secret".into(), resource_id: "k".into(), action: "read".into() };
        assert!(!check_resource(&core, &req).unwrap().allowed);
        // A non-member uses the local session's default role (owner), like the IPC policy check.
        let other = CheckResourceRequest { user_id: "local".into(), ..req };
        assert!(check_resource(&core, &other).unwrap().allowed);
        let bad = CheckResourceRequest { resource_type: "cluster".into(), ..other };
        assert_eq!(check_resource(&core, &bad).unwrap_err().code, "INVALID_PAYLOAD");
    }

    #[test]
    fn require_permission_uses_session_role() {
        let core = core();
        assert!(require_permission(&core, "manage:credentials", None).is_ok());
        core.policy_session.write().default_role = "developer".into();
        assert_eq!(require_permission(&core, "manage:credentials", None).unwrap_err().code, "UNAUTHORIZED");
        core.policy_session.write().enforcement_enabled = false;
        assert!(require_permission(&core, "manage:credentials", None).is_ok());
    }

    /// The in-process cases `tests/authorization.e2e.spec.ts` asserted against the Electron
    /// main-process modules (`rbacModel`, `resourceAuthorizer`, `tenantIsolation`,
    /// `serverPolicyEnforcer`), asserted here against the Rust implementation instead.
    #[test]
    fn authorization_spec_cases() {
        // RBAC hierarchy and permissions (TASK-AUTHZ-001).
        assert!(has_role("admin", "developer"));
        assert!(!has_role("developer", "admin"));
        assert!(has_permission("developer", "write:files"));
        assert!(!has_permission("member", "write:files"));
        assert!(has_permission("reviewer", "approve:permissions"));

        // Resource-level authorization (TASK-AUTHZ-003).
        let main_dev = check_branch_access("main", "developer", "write");
        assert!(!main_dev.allowed && main_dev.is_protected);
        assert!(check_branch_access("main", "reviewer", "write").allowed);
        assert!(!check_file_access(".env", "developer", "read").allowed);
        assert!(check_file_access(".env", "admin", "read").allowed);

        // Organisation isolation (TASK-AUTHZ-004): denied and recorded.
        let guard = TenantIsolationGuard::default();
        let cross = guard.validate_boundary("org-alpha", "org-beta", Some("attacker"), Some("write:files"), None);
        assert!(!cross.allowed && cross.violation_logged);
        let violations = guard.violations();
        assert_eq!(violations.len(), 1);
        assert_eq!((violations[0].subject_org_id.as_str(), violations[0].target_org_id.as_str()), ("org-alpha", "org-beta"));
        assert_eq!(violations[0].user_id.as_deref(), Some("attacker"));

        // Server policy ALLOW (TASK-AUTHZ-005) for a trusted, non-org-admin developer of
        // org-alpha writing files in org-alpha at risk score 30.
        let subject = AuthSubject { user_id: "dev-1".into(), org_id: "org-alpha".into(), role: "developer".into(), is_org_admin: false, device_trust: "trusted".into() };
        let req = PolicyRequest { target_org_id: "org-alpha", project_id: "proj-1", permission: Some("write:files"), risk_score: Some(30), ..Default::default() };
        assert_eq!(evaluate_server_policy(&guard, &subject, &req).0, PolicyDecision::Allow);
        assert_eq!(guard.violations().len(), 1, "same-org access records no violation");
    }

    /// The cases of the Electron `serverPolicyEnforcer.test.ts`, plus the unverified-device rule.
    #[test]
    fn server_policy_combines_rbac_and_abac() {
        let guard = TenantIsolationGuard::default();
        let dev = AuthSubject { user_id: "dev-1".into(), org_id: "org-conflux".into(), role: "developer".into(), is_org_admin: false, device_trust: "trusted".into() };
        let base = PolicyRequest { target_org_id: "org-conflux", project_id: "proj-1", ..Default::default() };

        let write = PolicyRequest { permission: Some("write:files"), resource_type: Some("file"), resource_id: Some("src/index.ts"), action: Some("write"), risk_score: Some(20), ..base.clone() };
        let (d, reason) = evaluate_server_policy(&guard, &dev, &write);
        assert_eq!(d, PolicyDecision::Allow);
        assert!(reason.contains("authorized"));

        let compromised = AuthSubject { device_trust: "compromised".into(), ..dev.clone() };
        let (d, reason) = evaluate_server_policy(&guard, &compromised, &PolicyRequest { permission: Some("read:files"), ..base.clone() });
        assert_eq!(d, PolicyDecision::Deny);
        assert!(reason.contains("flagged as compromised"));

        let (d, reason) = evaluate_server_policy(&guard, &dev, &PolicyRequest { target_org_id: "org-other", permission: Some("read:files"), ..base.clone() });
        assert_eq!(d, PolicyDecision::Deny);
        assert!(reason.contains("cross-tenant operation"));
        assert_eq!(guard.violations().len(), 1);
        let org_admin = AuthSubject { is_org_admin: true, ..dev.clone() };
        assert_eq!(evaluate_server_policy(&guard, &org_admin, &PolicyRequest { target_org_id: "org-other", permission: Some("read:files"), ..base.clone() }).0, PolicyDecision::Allow);

        let member = AuthSubject { role: "member".into(), ..dev.clone() };
        let (d, reason) = evaluate_server_policy(&guard, &member, &PolicyRequest { permission: Some("write:files"), ..base.clone() });
        assert_eq!(d, PolicyDecision::Deny);
        assert!(reason.contains("does not have required permission"));

        let (d, reason) = evaluate_server_policy(&guard, &dev, &PolicyRequest { permission: Some("run:agent"), risk_score: Some(85), ..base.clone() });
        assert_eq!(d, PolicyDecision::RequireApproval);
        assert!(reason.contains("High-risk approval required"));

        let unverified = AuthSubject { device_trust: "unverified".into(), ..dev.clone() };
        assert_eq!(evaluate_server_policy(&guard, &unverified, &PolicyRequest { risk_score: Some(51), ..base.clone() }).0, PolicyDecision::Deny);
        assert_eq!(evaluate_server_policy(&guard, &unverified, &PolicyRequest { action: Some("delete"), ..base.clone() }).0, PolicyDecision::Deny);
        assert_eq!(evaluate_server_policy(&guard, &unverified, &PolicyRequest { permission: Some("read:files"), risk_score: Some(10), ..base.clone() }).0, PolicyDecision::Allow);

        // Resource rules apply: a developer may not write to the protected main branch.
        let main = PolicyRequest { resource_type: Some("branch"), resource_id: Some("main"), action: Some("write"), ..base };
        assert_eq!(evaluate_server_policy(&guard, &dev, &main).0, PolicyDecision::Deny);
    }

    #[test]
    fn tenant_guard_denies_and_records_cross_org_access() {
        let g = TenantIsolationGuard::default();
        assert!(g.validate_boundary("org-a", "org-a", None, None, None).allowed);
        let denied = g.validate_boundary("org-a", "org-b", Some("u1"), Some("read"), Some("p9"));
        assert!(!denied.allowed && denied.violation_logged);
        assert_eq!(g.violations().len(), 1);
        assert_eq!(g.violations()[0].target_org_id, "org-b");
    }
}
