//! Capability broker (port of `agent/capabilityBroker.ts`) over the policy domain's
//! `evaluate_capability`: capability list → project policy (explicit DENY always wins,
//! remembered permissions, rule scopes) → `autoApproveHighRisk` override → high-risk default.

use std::path::Path;

use serde_json::Value;

use super::repo::Agent;
use super::tools::ToolSpec;
use crate::db::Db;
use crate::domains::policy::evaluator::{evaluate_capability, CapabilityEvaluation, CapabilityRequest, PolicyStore};

/// `CapabilityBroker.evaluate`. `workspace` enables the full policy evaluation.
pub fn evaluate(
    db: &Db,
    store: &PolicyStore,
    agent: &Agent,
    tool: &ToolSpec,
    workspace: Option<(&str, Option<&Path>)>,
    parameters: &Value,
    resource_path: Option<&str>,
) -> CapabilityEvaluation {
    evaluate_capability(
        db,
        store,
        &CapabilityRequest {
            agent_id: &agent.agent_id,
            agent_capabilities: &agent.capabilities,
            auto_approve_high_risk: agent.auto_approve_high_risk(),
            tool_name: &tool.name,
            required_capability: &tool.required_capability,
            tool_risk: &tool.risk,
            workspace,
            parameters,
            task_type: None,
            resource_path,
        },
    )
}

/// The pre-execution check of `authorizeAndExecute` (capability + approval, no workspace
/// context, exactly as the TS re-evaluated it).
pub fn authorize(db: &Db, store: &PolicyStore, agent: &Agent, tool: &ToolSpec, human_approved: bool) -> Result<(), String> {
    let e = evaluate(db, store, agent, tool, None, &Value::Object(Default::default()), None);
    if !e.allowed {
        return Err(format!(
            "Agent '{}' denied access to tool '{}': missing required capability '{}'.",
            agent.agent_id, tool.name, tool.required_capability
        ));
    }
    if e.requires_approval && !human_approved {
        return Err(format!("Tool '{}' requires explicit human approval before execution.", tool.name));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::agent::tools::ToolRegistry;
    use serde_json::json;

    fn agent(caps: &[&str], perms: Value) -> Agent {
        Agent {
            agent_id: "agent-1".into(),
            project_id: "p1".into(),
            name: "A".into(),
            role: "general".into(),
            status: "idle".into(),
            runtime_type: "local".into(),
            capabilities: caps.iter().map(|s| s.to_string()).collect(),
            permissions: perms,
            current_task_id: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn capability_policy_and_overrides() {
        let db = Db::memory().unwrap();
        crate::domains::checks::testing::seed(&db, "C:/w");
        let store = PolicyStore::new(None);
        let reg = ToolRegistry::default();
        let (read, run, write) = (reg.get("read_file").unwrap(), reg.get("run_command").unwrap(), reg.get("write_file").unwrap());
        let empty = json!({});
        let a = agent(&["fs:read", "fs:write"], json!({}));
        assert!(evaluate(&db, &store, &a, &read, None, &empty, None).allowed);
        let denied = evaluate(&db, &store, &a, &run, None, &empty, None);
        assert!(!denied.allowed);
        assert_eq!(denied.reason.as_deref(), Some("Agent does not possess the required capability 'exec:run'."));
        assert!(authorize(&db, &store, &a, &run, true).unwrap_err().contains("missing required capability 'exec:run'"));

        let runner = agent(&["exec:run"], json!({}));
        let e = evaluate(&db, &store, &runner, &run, None, &empty, None);
        assert!(e.allowed && e.requires_approval);
        assert!(authorize(&db, &store, &runner, &run, false).is_err());
        assert!(authorize(&db, &store, &runner, &run, true).is_ok());
        let trusted = agent(&["exec:run"], json!({ "autoApproveHighRisk": true }));
        assert!(!evaluate(&db, &store, &trusted, &run, None, &empty, None).requires_approval);

        // Workspace policy: DENY on secrets wins even for an agent with the capability.
        let env = json!({ "relativePath": ".env", "content": "x" });
        let e = evaluate(&db, &store, &a, &write, Some(("ws1", None)), &env, None);
        assert!(!e.allowed);
        assert_eq!(e.decision_state, "DENY");
        let ok = evaluate(&db, &store, &a, &write, Some(("ws1", None)), &json!({ "relativePath": "src/a.ts" }), None);
        assert!(ok.allowed && !ok.requires_approval);
    }
}
