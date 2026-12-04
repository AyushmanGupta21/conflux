//! Desktop policy check (port of `authz/desktopPolicyInterceptor.ts` + `rbacModel.ts`).
//! Runs for every call after the request is parsed and before the handler executes.

use serde_json::Value;

use super::Ctx;
use crate::error::{IpcError, IpcResult};

pub const ROLES: [&str; 6] = ["member", "developer", "reviewer", "maintainer", "admin", "owner"];

pub fn role_rank(role: &str) -> u8 {
    match role {
        "member" => 10,
        "developer" => 20,
        "reviewer" => 30,
        "maintainer" => 40,
        "admin" => 50,
        "owner" => 60,
        _ => 0,
    }
}

/// Minimum role for each permission (the role tiers are cumulative).
fn permission_min_role(permission: &str) -> Option<&'static str> {
    Some(match permission {
        "read:workspace" | "read:files" | "read:git" | "read:issues" | "read:audit" => "member",
        "write:files" | "write:branches" | "run:agent" | "execute:terminal" => "developer",
        "review:changes" | "approve:permissions" | "merge:branches" => "reviewer",
        "manage:toolchain" | "manage:policies" | "manage:deployments" => "maintainer",
        "manage:members" | "manage:project_settings" | "manage:credentials" => "admin",
        "delete:project" | "transfer:ownership" | "manage:billing" => "owner",
        _ => return None,
    })
}

pub fn has_permission(role: &str, permission: &str) -> bool {
    match permission_min_role(permission) {
        Some(min) => role_rank(role) >= role_rank(min),
        None => false,
    }
}

/// Channels that need a specific permission (unlisted channels are unrestricted).
pub fn required_permission(channel: &str) -> Option<&'static str> {
    Some(match channel {
        "workspace:readFile" => "read:files",
        "workspace:writeFile" => "write:files",
        // The explorer's file actions (create, rename, delete files and folders).
        "workspace:createFile" | "workspace:createDirectory" | "workspace:renamePath" | "workspace:deletePath" => "write:files",
        "terminal:create" | "terminal:write" => "execute:terminal",
        "git:switchBranch" => "write:branches",
        "git:commit" | "git:init" | "git:clone" => "write:files",
        "agent:startRun" => "run:agent",
        // Agent sessions: whoever may give agents work may open, name and close sessions.
        "agent:createAgent" | "agent:renameAgent" | "agent:closeAgent" => "run:agent",
        // Which model an agent's runs use (its provider key and spend).
        "model:setAgentModel" => "run:agent",
        "approval:decide" => "approve:permissions",
        "policy:updateProjectPolicy" => "manage:policies",
        "toolchain:detect" => "manage:toolchain",
        // Production-affecting deployment actions (stricter than the Electron app, which had no check).
        "deployment:approveProductionDeployment" | "deployment:rollback" => "manage:deployments",
        // Registering an MCP server launches a program; invoking its tools acts like an agent.
        "mcp:registerServer" | "mcp:startServer" => "manage:toolchain",
        "mcp:invokeTool" => "run:agent",
        // Platform credentials: API keys and webhook secrets.
        "platform:createApiKey" | "platform:revokeApiKey" | "platform:registerWebhook" => "manage:credentials",
        // Team coordination state of a shared project (read-only; the server checks membership too).
        "team:getStatus" | "team:getChangeset" | "team:getAutoReceive" => "read:workspace",
        // Writes to the shared board and messages to agents (the server checks `task.write` too).
        "team:createWorkItem" | "team:addSubtasks" | "team:sendMessage" => "write:files",
        // Slice 7: a person applies a teammate's changes to their own checkout (writes files).
        "team:applyChanges" | "team:takeTheirs" | "team:keepMine" => "write:files",
        // G4: letting teammates' changes be written to this checkout without a click.
        "team:setAutoReceive" => "write:files",
        // Project files from a teammate: list their snapshots and read a conflict's copy (read),
        // share this folder's files or copy a teammate's into it (writes files / shares them).
        "team:listSnapshots" | "team:getSnapshotFile" => "read:workspace",
        "team:publishSnapshot" | "team:importSnapshot" => "write:files",
        // A person replaces a shared document with the file on their disk (for everyone).
        "collab:useDiskVersion" => "write:files",
        // A project-wide setting (owners and admins; the server checks `project.settings`).
        "cloud:setSharing" => "manage:project_settings",
        // Phase 5: a person creates a local branch from a work item's changesets (no push).
        "team:exportWorkBranch" => "write:branches",
        _ => return None,
    })
}

pub fn check(ctx: &Ctx, channel: &str, request: &Value) -> IpcResult<()> {
    let session = ctx.core.policy_session.read().clone();
    if !session.enforcement_enabled {
        return Ok(());
    }
    let Some(permission) = required_permission(channel) else { return Ok(()) };
    let scope = request
        .get("projectId")
        .or_else(|| request.get("workspaceId"))
        .and_then(Value::as_str);

    let mut role = session.default_role.clone();
    if let Some(scope) = scope {
        if let Some(m) = ctx.core.memberships.read().get(&(session.user_id.clone(), scope.to_string())) {
            if m.status != "active" {
                return Err(IpcError::unauthorized(format!("User membership in project {scope} is {}.", m.status)));
            }
            role = m.role.clone();
        }
    }
    if !has_permission(&role, permission) {
        return Err(IpcError::unauthorized(format!(
            "Operation on channel \"{channel}\" denied: requires permission \"{permission}\", user has role \"{role}\"."
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tiers_are_cumulative() {
        assert!(has_permission("owner", "read:files"));
        assert!(has_permission("developer", "execute:terminal"));
        assert!(!has_permission("member", "write:files"));
        assert!(!has_permission("reviewer", "manage:policies"));
        assert!(has_permission("maintainer", "manage:policies"));
        assert!(!has_permission("admin", "manage:billing"));
        assert!(!has_permission("owner", "made:up"));
    }

    #[test]
    fn privileged_channels_are_mapped() {
        assert_eq!(required_permission("git:clone"), Some("write:files"));
        assert_eq!(required_permission("terminal:write"), Some("execute:terminal"));
        assert_eq!(required_permission("app:getVersion"), None);
        assert_eq!(required_permission("team:getStatus"), Some("read:workspace"));
        assert_eq!(required_permission("team:getChangeset"), Some("read:workspace"));
        assert_eq!(required_permission("team:getAutoReceive"), Some("read:workspace"));
        assert_eq!(required_permission("team:listSnapshots"), Some("read:workspace"));
        assert_eq!(required_permission("team:getSnapshotFile"), Some("read:workspace"));
        assert_eq!(required_permission("team:exportWorkBranch"), Some("write:branches"));
        assert_eq!(required_permission("model:setAgentModel"), Some("run:agent"));
        for channel in ["agent:createAgent", "agent:renameAgent", "agent:closeAgent"] {
            assert_eq!(required_permission(channel), Some("run:agent"), "{channel}");
        }
        assert_eq!(required_permission("cloud:setSharing"), Some("manage:project_settings"));
        assert!(!has_permission("maintainer", "manage:project_settings") && has_permission("admin", "manage:project_settings"));
        assert!(!has_permission("member", "run:agent"), "a viewer cannot change an agent's model");
        for channel in ["team:createWorkItem", "team:addSubtasks", "team:sendMessage", "team:applyChanges", "team:takeTheirs", "team:keepMine", "team:setAutoReceive", "collab:useDiskVersion", "team:publishSnapshot", "team:importSnapshot"] {
            assert_eq!(required_permission(channel), Some("write:files"), "{channel}");
        }
        assert!(!has_permission("member", "write:files"), "a viewer cannot write to the shared board");
        for channel in ["workspace:createFile", "workspace:createDirectory", "workspace:renamePath", "workspace:deletePath"] {
            assert_eq!(required_permission(channel), Some("write:files"), "{channel}");
        }
    }
}
