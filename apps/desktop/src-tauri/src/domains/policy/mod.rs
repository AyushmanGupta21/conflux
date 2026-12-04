//! `policy:*` and `approval:*` channels (port of `ipc/handlers/policy.ts`,
//! `policy/policyEvaluator.ts`, `policy/approvalRepository.ts`).
//!
//! Service API for the agent runtime / capability broker (all take `&Db` + the managed
//! [`PolicyState`], see [`state`]):
//! - [`evaluator::evaluate`] — policy decision for one tool call,
//! - [`evaluator::evaluate_capability`] — the capability broker's check (capability, policy,
//!   `autoApproveHighRisk` override),
//! - [`approvals::create_approval`] / [`approvals::decide_approval`] / [`approvals::cleanup_expired`]
//!   with [`approvals::parameters_hash`], and [`approvals::ApprovalHub`] to await a decision.
//!
//! `policy:updateProjectPolicy` and `approval:decide` are permission-gated in `ipc::policy`.
//! Both are audited here.

pub mod approvals;
pub mod evaluator;

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use self::approvals::{ApprovalHub, ApprovalRecord, DecideOptions};
use self::evaluator::{PolicyRule, PolicyStore};
use super::checks::{one_of, opt_one_of, required};
use super::workspace::require_active;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::services::audit::{self, Actor};

/// Long-lived policy state: project policies and approval waiters.
pub struct PolicyState {
    pub store: PolicyStore,
    pub hub: ApprovalHub,
}

pub fn state(app: &AppHandle) -> Arc<PolicyState> {
    app.state::<Arc<PolicyState>>().inner().clone()
}

pub fn init(app: &AppHandle) {
    let core = app.state::<Arc<crate::state::Core>>().inner().clone();
    let dir = core.paths.data_dir.join("policies");
    app.manage(Arc::new(PolicyState { store: PolicyStore::new(Some(dir)), hub: ApprovalHub::default() }));
}

/// Releases runs waiting on approvals (they see a rejection) at app exit.
pub fn shutdown(app: &AppHandle) {
    if let Some(s) = app.try_state::<Arc<PolicyState>>() {
        s.hub.reject_all();
    }
}

// ------------------------------------------------------------------ requests

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetRequest {
    workspace_id: String,
    #[allow(dead_code)] // accepted for contract parity; rules are returned for every agent
    agent_id: Option<String>,
}

#[derive(Serialize)]
struct GetResponse {
    rules: Vec<PolicyRule>,
    version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateRequest {
    workspace_id: String,
    rules: Vec<PolicyRule>,
}

#[derive(Serialize)]
struct Success {
    success: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListRequest {
    workspace_id: String,
    status: Option<String>,
    run_id: Option<String>,
}

#[derive(Serialize)]
struct ListResponse {
    approvals: Vec<ApprovalRecord>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecideRequest {
    workspace_id: String,
    approval_id: String,
    decision: String,
    remember_decision: Option<bool>,
    duration_hours: Option<f64>,
}

impl DecideRequest {
    fn validate(&self) -> IpcResult<()> {
        required("workspaceId", &self.workspace_id)?;
        required("approvalId", &self.approval_id)?;
        one_of("decision", &self.decision, &["approved", "rejected"])?;
        if self.duration_hours.is_some_and(|h| !h.is_finite() || h <= 0.0) {
            return Err(IpcError::invalid("durationHours must be a positive number."));
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionListRequest {
    workspace_id: String,
}

#[derive(Serialize)]
struct PermissionListResponse {
    permissions: Vec<approvals::PersistentPermission>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionRevokeRequest {
    workspace_id: String,
    permission_id: String,
}

#[derive(Serialize)]
struct PermissionRevokeResponse {
    success: bool,
}

pub fn register(r: &mut Registry) {
    // Remembered ("always allow") agent permissions for the open workspace.
    r.add("permission:list", |ctx: Ctx, req: PermissionListRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        Ok(PermissionListResponse { permissions: approvals::list_permissions(&ctx.core.db, &ws.workspace_id)? })
    });

    r.add("permission:revoke", |ctx: Ctx, req: PermissionRevokeRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        required("permissionId", &req.permission_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let success = approvals::revoke_permission(&ctx.core.db, &ws.workspace_id, &req.permission_id)?;
        if success {
            audit::record_quiet(
                &ctx.core.db,
                audit::Record {
                    workspace_id: &ws.workspace_id,
                    category: "policy",
                    action: "permission.revoked",
                    actor: Actor::user(&ctx.core.policy_session.read().user_id),
                    status: "success",
                    resource_id: Some(&req.permission_id),
                    resource_type: Some("persistent_permission"),
                    metadata: serde_json::json!({}),
                },
            );
        }
        Ok(PermissionRevokeResponse { success })
    });

    r.add("policy:get", |ctx: Ctx, req: GetRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let policy = state(&ctx.app).store.get(&ws.workspace_id, Some(&ws.root()));
        Ok(GetResponse { rules: policy.rules, version: policy.version })
    });

    r.add("policy:updateProjectPolicy", |ctx: Ctx, req: UpdateRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        for rule in &req.rules {
            rule.validate()?;
        }
        let ws = require_active(&ctx, &req.workspace_id)?;
        let count = req.rules.len();
        state(&ctx.app).store.save(&ws.workspace_id, req.rules, Some(&ws.root()));
        audit::record_quiet(
            &ctx.core.db,
            audit::Record {
                workspace_id: &ws.workspace_id,
                category: "policy",
                action: "policy.rules_updated",
                actor: Actor { kind: "user".into(), id: "current_user".into(), name: Some("Current User".into()) },
                status: "success",
                resource_id: None,
                resource_type: None,
                metadata: serde_json::json!({ "ruleCount": count }),
            },
        );
        Ok(Success { success: true })
    });

    r.add("approval:list", |ctx: Ctx, req: ListRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("status", &req.status, &approvals::STATUSES)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        approvals::cleanup_expired(&ctx.core.db, Some(&ws.workspace_id))?;
        let list = approvals::list_approvals(&ctx.core.db, &ws.workspace_id, req.status.as_deref(), req.run_id.as_deref())?;
        Ok(ListResponse { approvals: list })
    });

    r.add("approval:decide", |ctx: Ctx, req: DecideRequest| async move {
        req.validate()?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        // Only approvals of the open workspace can be decided.
        let in_workspace = approvals::get_approval(&ctx.core.db, &req.approval_id)?.is_some_and(|a| a.workspace_id == ws.workspace_id);
        let decided = if in_workspace {
            let options = DecideOptions {
                decided_by: Some("human".into()),
                remember_decision: req.remember_decision.unwrap_or(false),
                duration_hours: req.duration_hours,
            };
            approvals::decide_approval(&ctx.core.db, &req.approval_id, &req.decision, &options)?
        } else {
            None
        };
        let success = decided.is_some();
        audit::record_quiet(
            &ctx.core.db,
            audit::Record {
                workspace_id: &ws.workspace_id,
                category: "approval",
                action: &format!("approval.{}", req.decision),
                actor: Actor { kind: "user".into(), id: "human".into(), name: Some("Security Reviewer".into()) },
                status: if success { "success" } else { "failure" },
                resource_id: Some(&req.approval_id),
                resource_type: Some("approval"),
                metadata: serde_json::json!({
                    "rememberDecision": req.remember_decision,
                    "outcome": decided.as_ref().map(|d| d.status.clone()),
                }),
            },
        );
        if let Some(record) = &decided {
            // A waiting run proceeds only on an actual approval (never on `expired`).
            state(&ctx.app).hub.resolve(&record.approval_id, record.status == "approved");
        }
        Ok(Success { success })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decide_request_validation() {
        let parse = |v: serde_json::Value| serde_json::from_value::<DecideRequest>(v).unwrap().validate();
        assert!(parse(serde_json::json!({ "workspaceId": "w", "approvalId": "a", "decision": "approved" })).is_ok());
        assert!(parse(serde_json::json!({ "workspaceId": "w", "approvalId": "a", "decision": "maybe" })).is_err());
        assert!(parse(serde_json::json!({ "workspaceId": "w", "approvalId": "a", "decision": "approved", "durationHours": 0 })).is_err());
        assert!(parse(serde_json::json!({ "workspaceId": "w", "approvalId": "", "decision": "rejected" })).is_err());
    }

    #[test]
    fn policy_rules_parse_and_validate() {
        let rule: PolicyRule = serde_json::from_value(serde_json::json!({
            "ruleId": "r", "name": "n", "scope": "project", "toolPattern": "*", "effect": "DENY", "riskClass": "high", "priority": 2, "extra": true
        }))
        .unwrap();
        assert!(rule.validate().is_ok());
        let json = serde_json::to_value(&rule).unwrap();
        assert_eq!(json["priority"], 2);
        assert!(json.get("agentId").is_none());
        let bad = PolicyRule { effect: "MAYBE".into(), ..rule.clone() };
        assert!(bad.validate().is_err());
        let frac = PolicyRule { priority: serde_json::Number::from_f64(1.5), ..rule };
        assert!(frac.validate().is_err());
    }
}
