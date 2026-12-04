//! Enterprise policy engine (port of `enterprise/enterprisePolicyService.ts`,
//! TASK-ENT-007..011). Pure functions over an organisation's [`PolicySettings`]; callers
//! fetch the settings with `enterprise::org_settings`.

use super::model::{ApprovedModelPolicy, ApprovedToolPolicy, ConcurrencyPolicy, DeploymentPolicy};

#[derive(Debug, Clone, PartialEq)]
pub struct PolicyCheck {
    pub allowed: bool,
    pub reason: String,
}

fn allow(reason: &str) -> PolicyCheck {
    PolicyCheck { allowed: true, reason: reason.into() }
}

fn deny(reason: String) -> PolicyCheck {
    PolicyCheck { allowed: false, reason }
}

/// Approved model policy (TASK-ENT-008).
pub fn is_model_allowed(policy: &ApprovedModelPolicy, provider: &str, model: &str, is_confidential: bool) -> PolicyCheck {
    let provider_lc = provider.to_lowercase();
    if policy.require_local_for_confidential && is_confidential && provider_lc != "ollama" && provider_lc != "local" {
        return deny(format!(
            "Enterprise policy requires a local model (e.g. Ollama) for confidential workspaces. Provider \"{provider}\" is not local."
        ));
    }
    if !policy.block_unapproved {
        return allow("Unapproved models allowed by policy.");
    }
    if !policy.allowed_providers.iter().any(|p| p == "*" || p.to_lowercase() == provider_lc) {
        return deny(format!(
            "Model provider \"{provider}\" is not on the organization's approved provider list ({}).",
            policy.allowed_providers.join(", ")
        ));
    }
    let model_lc = model.to_lowercase();
    if !policy.allowed_models.iter().any(|m| m == "*" || m.to_lowercase() == model_lc) {
        return deny(format!("Model \"{model}\" is not on the organization's approved model list ({}).", policy.allowed_models.join(", ")));
    }
    allow("Model approved by enterprise policy.")
}

/// Approved tool & MCP policy (TASK-ENT-009).
pub fn is_tool_allowed(policy: &ApprovedToolPolicy, tool: &str, mcp_server: Option<&str>) -> PolicyCheck {
    let tool_lc = tool.to_lowercase();
    if let Some(blocked) = policy.blocked_shell_commands.iter().find(|b| !b.is_empty() && tool_lc.contains(&b.to_lowercase())) {
        return deny(format!("Tool execution blocked: contains prohibited command \"{blocked}\"."));
    }
    if let Some(server) = mcp_server {
        if !policy.allowed_mcp_servers.iter().any(|s| s == "*") && !policy.allowed_mcp_servers.iter().any(|s| s.eq_ignore_ascii_case(server)) {
            return deny(format!(
                "MCP server \"{server}\" is not in the approved MCP servers list ({}).",
                policy.allowed_mcp_servers.join(", ")
            ));
        }
    }
    allow("Tool approved by enterprise policy.")
}

/// Deployment policy (TASK-ENT-010). `target_env`: `development | staging | production`.
pub fn can_deploy(policy: &DeploymentPolicy, target_env: &str, branch: &str, approver_count: i64) -> PolicyCheck {
    if target_env == "production" {
        if policy.require_approval_for_production && approver_count < policy.min_reviewers {
            return deny(format!("Production deployment requires at least {} approval(s), but has {approver_count}.", policy.min_reviewers));
        }
        let matches = policy.allowed_branches.iter().any(|p| match p.strip_suffix("/*") {
            Some(prefix) => branch.starts_with(prefix),
            None => branch == p,
        });
        if !matches {
            return deny(format!(
                "Production deployments are only allowed from branches matching [{}], branch was \"{branch}\".",
                policy.allowed_branches.join(", ")
            ));
        }
    }
    allow("Deployment authorized by enterprise policy.")
}

/// Agent concurrency quota (TASK-ENT-011).
pub fn can_spawn_agent(policy: &ConcurrencyPolicy, active_user_agents: i64, total_org_agents: i64) -> PolicyCheck {
    if active_user_agents >= policy.max_concurrent_agents_per_user {
        return deny(format!(
            "User concurrency quota exceeded: user has {active_user_agents} active agents (max allowed: {}).",
            policy.max_concurrent_agents_per_user
        ));
    }
    if total_org_agents >= policy.max_concurrent_agents_per_org {
        return deny(format!(
            "Organization agent quota exceeded: organization has {total_org_agents} active agents (max allowed: {}).",
            policy.max_concurrent_agents_per_org
        ));
    }
    allow("Agent spawn permitted within concurrency limits.")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_policy() {
        let p = ApprovedModelPolicy::default();
        assert!(is_model_allowed(&p, "Anthropic", "claude-x", false).allowed);
        assert!(!is_model_allowed(&p, "mistral", "m", false).allowed);
        let pinned = ApprovedModelPolicy { allowed_models: vec!["claude-a".into()], require_local_for_confidential: true, ..p.clone() };
        assert!(!is_model_allowed(&pinned, "anthropic", "claude-b", false).allowed);
        assert!(!is_model_allowed(&pinned, "anthropic", "claude-a", true).allowed);
        let open = ApprovedModelPolicy { block_unapproved: false, ..p };
        assert!(is_model_allowed(&open, "mistral", "m", false).allowed);
    }

    #[test]
    fn tool_deploy_and_concurrency_policies() {
        let tools = ApprovedToolPolicy::default();
        assert!(!is_tool_allowed(&tools, "MKFS.ext4 /dev/sda", None).allowed);
        assert!(is_tool_allowed(&tools, "read_file", Some("anything")).allowed);

        let d = DeploymentPolicy::default();
        assert!(!can_deploy(&d, "production", "main", 0).allowed);
        assert!(can_deploy(&d, "production", "release/2.0", 1).allowed);
        assert!(!can_deploy(&d, "production", "feature/x", 1).allowed);
        assert!(can_deploy(&d, "staging", "feature/x", 0).allowed);

        let c = ConcurrencyPolicy::default();
        assert!(can_spawn_agent(&c, 4, 19).allowed);
        assert!(!can_spawn_agent(&c, 5, 0).allowed);
        assert!(!can_spawn_agent(&c, 0, 20).allowed);
    }
}
