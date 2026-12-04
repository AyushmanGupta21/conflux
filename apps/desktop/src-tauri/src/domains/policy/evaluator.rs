//! Policy evaluation (port of `policy/policyEvaluator.ts` and `agent/capabilityBroker.ts#evaluate`).
//!
//! Precedence (TASK-POLICY-004/009):
//!   1. any matching rule with effect `DENY` wins,
//!   2. an active persistent permission allows,
//!   3. otherwise the most specific matching scope decides: agent > task > project > org,
//!   4. no match: high/critical tool risk → `ASK_USER`, low/medium → `ALLOW`.
//!
//! Deliberate hardening versus the Electron app:
//! - explicit `DENY` (e.g. the baseline `.env` / key-file rule) is checked *before* persistent
//!   permissions, so a remembered approval can never unlock a denied resource;
//! - project policies saved through `policy:updateProjectPolicy` are stored in the app's data
//!   directory (trusted). A `.conflux/policy.json` shipped inside the repository is untrusted:
//!   only its restrictive rules (anything but `ALLOW`) are honoured.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use parking_lot::RwLock;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::approvals;
use crate::db::{now_ms, Db};
use crate::error::{IpcError, IpcResult};

pub const DECISIONS: [&str; 4] = ["ALLOW", "DENY", "ASK_USER", "REQUIRE_APPROVER"];
pub const RISK_CLASSES: [&str; 4] = ["low", "medium", "high", "critical"];
pub const SCOPES: [&str; 4] = ["agent", "task", "project", "org"];

/// Mirrors `policyRuleSchema`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PolicyRule {
    pub rule_id: String,
    pub name: String,
    pub scope: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_type: Option<String>,
    pub tool_pattern: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub action_pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_pattern: Option<String>,
    pub effect: String,
    pub risk_class: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<serde_json::Number>,
}

impl PolicyRule {
    pub fn validate(&self) -> IpcResult<()> {
        let req = |field: &str, v: &str| {
            if v.is_empty() { Err(IpcError::invalid(format!("Policy rule {field} must not be empty."))) } else { Ok(()) }
        };
        let enumerated = |field: &str, v: &str, allowed: &[&str]| {
            if allowed.contains(&v) {
                Ok(())
            } else {
                Err(IpcError::invalid(format!("Policy rule {field} must be one of: {}.", allowed.join(", "))))
            }
        };
        req("ruleId", &self.rule_id)?;
        req("name", &self.name)?;
        req("toolPattern", &self.tool_pattern)?;
        enumerated("scope", &self.scope, &SCOPES)?;
        enumerated("effect", &self.effect, &DECISIONS)?;
        enumerated("riskClass", &self.risk_class, &RISK_CLASSES)?;
        if let Some(p) = &self.priority {
            let integral = p.is_i64() || p.is_u64() || p.as_f64().is_some_and(|f| f.fract() == 0.0);
            if !integral {
                return Err(IpcError::invalid("Policy rule priority must be an integer."));
            }
        }
        Ok(())
    }
}

/// Mirrors `projectPolicySchema`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPolicy {
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    pub rules: Vec<PolicyRule>,
    pub updated_at: i64,
}

impl ProjectPolicy {
    fn empty() -> Self {
        Self { version: "1.0.0".into(), project_id: None, rules: Vec::new(), updated_at: now_ms() }
    }
}

fn rule(id: &str, name: &str, tool: &str, resource: Option<&str>, effect: &str, risk: &str) -> PolicyRule {
    PolicyRule {
        rule_id: id.into(),
        name: name.into(),
        scope: "org".into(),
        agent_id: None,
        task_type: None,
        tool_pattern: tool.into(),
        action_pattern: None,
        resource_pattern: resource.map(Into::into),
        effect: effect.into(),
        risk_class: risk.into(),
        priority: None,
    }
}

/// Built-in organisation baseline (TASK-POLICY-006).
pub fn baseline_rules() -> Vec<PolicyRule> {
    vec![
        rule("rule-default-read", "Default allow read operations", "read_*|search_*|get_*|list_*", None, "ALLOW", "low"),
        rule("rule-default-git-read", "Default allow git inspect", "git_status|git_diff|git_log", None, "ALLOW", "low"),
        rule("rule-default-write", "Default allow file writes", "write_file|edit_file", None, "ALLOW", "medium"),
        rule(
            "rule-default-terminal-exec",
            "Require approval for terminal command execution",
            "terminal_exec|shell_execute|bash|run_command",
            None,
            "REQUIRE_APPROVER",
            "high",
        ),
        rule(
            "rule-default-deny-secrets",
            "Deny access to secret env files",
            "*",
            Some("**/.env*|**/id_rsa*|**/*.pem|**/*.key"),
            "DENY",
            "critical",
        ),
    ]
}

/// Glob → anchored, case-insensitive regex: `**` any characters, `*` within one segment,
/// `?` one character. With `leading_globstar`, a leading `**/` also matches the root.
pub fn glob_regex(pattern: &str, leading_globstar: bool) -> Option<Regex> {
    let (prefix, body) = match pattern.strip_prefix("**/") {
        Some(rest) if leading_globstar => ("^(?:.*/)?", rest),
        _ => ("^", pattern),
    };
    let mut out = String::from("(?i)");
    out.push_str(prefix);
    let chars: Vec<char> = body.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '*' if chars.get(i + 1) == Some(&'*') => {
                out.push_str(".*");
                i += 2;
                continue;
            }
            '*' => out.push_str("[^/]*"),
            '?' => out.push('.'),
            c => out.push_str(&regex::escape(&c.to_string())),
        }
        i += 1;
    }
    out.push('$');
    Regex::new(&out).ok()
}

fn match_single(pattern: &str, text: &str) -> bool {
    if pattern == "*" || pattern == "**" {
        return true;
    }
    glob_regex(pattern, true).is_some_and(|r| r.is_match(text))
}

/// `a|b|c` alternatives; an absent or `*` pattern matches everything, an empty text nothing.
pub fn matches_pattern(pattern: Option<&str>, text: &str) -> bool {
    match pattern {
        None | Some("") | Some("*") | Some("**") => true,
        Some(_) if text.is_empty() => false,
        Some(p) => p.split('|').any(|sub| match_single(sub.trim(), text)),
    }
}

/// Project policies: memory cache over the trusted app-data store, with the repository's
/// `.conflux/policy.json` as an untrusted, tighten-only fallback.
pub struct PolicyStore {
    dir: Option<PathBuf>,
    cache: RwLock<HashMap<String, ProjectPolicy>>,
}

impl PolicyStore {
    /// `dir` is the trusted store (`<app data>/policies`); `None` keeps policies in memory only.
    pub fn new(dir: Option<PathBuf>) -> Self {
        Self { dir, cache: RwLock::new(HashMap::new()) }
    }

    fn store_file(&self, workspace_id: &str) -> Option<PathBuf> {
        let name = hex::encode(Sha256::digest(workspace_id.as_bytes()));
        self.dir.as_ref().map(|d| d.join(format!("{name}.json")))
    }

    fn read_policy(path: &Path) -> Option<ProjectPolicy> {
        let raw = std::fs::read_to_string(path).ok()?;
        let mut policy: ProjectPolicy = serde_json::from_str(&raw).ok()?;
        policy.rules.retain(|r| r.validate().is_ok());
        Some(policy)
    }

    pub fn get(&self, workspace_id: &str, workspace_path: Option<&Path>) -> ProjectPolicy {
        if let Some(p) = self.cache.read().get(workspace_id) {
            return p.clone();
        }
        let trusted = self.store_file(workspace_id).and_then(|f| Self::read_policy(&f));
        let policy = trusted
            .or_else(|| {
                let mut repo = Self::read_policy(&workspace_path?.join(".conflux").join("policy.json"))?;
                let before = repo.rules.len();
                repo.rules.retain(|r| r.effect != "ALLOW");
                if repo.rules.len() != before {
                    log::warn!("ignored {} permissive rule(s) from the repository's .conflux/policy.json", before - repo.rules.len());
                }
                Some(repo)
            })
            .unwrap_or_else(ProjectPolicy::empty);
        self.cache.write().insert(workspace_id.to_string(), policy.clone());
        policy
    }

    /// Saves to memory, the trusted store and (best effort, like the Electron app) the
    /// workspace's `.conflux/policy.json`.
    pub fn save(&self, workspace_id: &str, rules: Vec<PolicyRule>, workspace_path: Option<&Path>) -> ProjectPolicy {
        let policy = ProjectPolicy { version: "1.0.0".into(), project_id: None, rules, updated_at: now_ms() };
        self.cache.write().insert(workspace_id.to_string(), policy.clone());
        let json = serde_json::to_string_pretty(&policy).unwrap_or_default();
        if let Some(file) = self.store_file(workspace_id) {
            let written = file.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|_| std::fs::write(&file, &json));
            if let Err(e) = written {
                log::warn!("project policy could not be persisted: {e}");
            }
        }
        if let Some(root) = workspace_path {
            let dir = root.join(".conflux");
            if std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(dir.join("policy.json"), &json)).is_err() {
                log::debug!("workspace policy file not written (read-only workspace?)");
            }
        }
        policy
    }
}

pub struct EvaluationContext<'a> {
    pub workspace_id: &'a str,
    pub workspace_path: Option<&'a Path>,
    pub agent_id: &'a str,
    pub tool_name: &'a str,
    /// The tool's input; `filePath`, `path` or `relativePath` is the resource if `resource_path` is absent.
    pub parameters: &'a Value,
    pub tool_risk: Option<&'a str>,
    pub task_type: Option<&'a str>,
    pub resource_path: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EvaluationResult {
    pub decision: String,
    pub risk_class: String,
    pub reason: String,
    pub matched_rule: Option<PolicyRule>,
    pub requires_approval: bool,
}

/// The resource a tool call touches (`filePath`, `path`, then `relativePath`).
pub fn resource_from_parameters(parameters: &Value) -> String {
    ["filePath", "path", "relativePath"]
        .iter()
        .find_map(|k| parameters.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()))
        .unwrap_or("")
        .to_string()
}

pub fn evaluate(db: &Db, store: &PolicyStore, ctx: &EvaluationContext<'_>) -> EvaluationResult {
    let resource = ctx.resource_path.filter(|r| !r.is_empty()).map(str::to_string).unwrap_or_else(|| resource_from_parameters(ctx.parameters));
    let resource = resource.replace('\\', "/");

    let policy = store.get(ctx.workspace_id, ctx.workspace_path);
    let rules: Vec<PolicyRule> = policy.rules.into_iter().chain(baseline_rules()).collect();
    let matching: Vec<&PolicyRule> = rules
        .iter()
        .filter(|r| {
            matches_pattern(Some(&r.tool_pattern), ctx.tool_name)
                && (r.resource_pattern.as_deref().is_none_or(str::is_empty) || matches_pattern(r.resource_pattern.as_deref(), &resource))
                && !(r.scope == "agent" && r.agent_id.as_deref().is_some_and(|a| !a.is_empty() && a != ctx.agent_id))
                && !(r.scope == "task" && r.task_type.as_deref().is_some_and(|t| !t.is_empty() && Some(t) != ctx.task_type))
        })
        .collect();

    if let Some(deny) = matching.iter().find(|r| r.effect == "DENY") {
        return EvaluationResult {
            decision: "DENY".into(),
            risk_class: deny.risk_class.clone(),
            reason: format!("Action denied by policy rule '{}'.", deny.name),
            matched_rule: Some((*deny).clone()),
            requires_approval: false,
        };
    }

    if approvals::has_persistent_permission(db, ctx.workspace_id, ctx.agent_id, ctx.tool_name, &resource) {
        return EvaluationResult {
            decision: "ALLOW".into(),
            risk_class: ctx.tool_risk.unwrap_or("medium").into(),
            reason: format!("Action allowed by active persistent permission for agent '{}'.", ctx.agent_id),
            matched_rule: None,
            requires_approval: false,
        };
    }

    for scope in SCOPES {
        if let Some(r) = matching.iter().find(|r| r.scope == scope) {
            return EvaluationResult {
                decision: r.effect.clone(),
                risk_class: r.risk_class.clone(),
                reason: format!("Evaluated by {scope}-level rule '{}': {}.", r.name, r.effect),
                matched_rule: Some((*r).clone()),
                requires_approval: r.effect == "ASK_USER" || r.effect == "REQUIRE_APPROVER",
            };
        }
    }

    let risk = ctx.tool_risk.unwrap_or("medium");
    if risk == "high" || risk == "critical" {
        return EvaluationResult {
            decision: "ASK_USER".into(),
            risk_class: risk.into(),
            reason: format!("High risk tool '{}' defaults to requiring user approval.", ctx.tool_name),
            matched_rule: None,
            requires_approval: true,
        };
    }
    EvaluationResult {
        decision: "ALLOW".into(),
        risk_class: risk.into(),
        reason: format!("Tool '{}' allowed by default fallback.", ctx.tool_name),
        matched_rule: None,
        requires_approval: false,
    }
}

/// What the capability broker knows about the agent and the tool it wants to call.
pub struct CapabilityRequest<'a> {
    pub agent_id: &'a str,
    pub agent_capabilities: &'a [String],
    /// `agent.permissions.autoApproveHighRisk`
    pub auto_approve_high_risk: bool,
    pub tool_name: &'a str,
    pub required_capability: &'a str,
    pub tool_risk: &'a str,
    /// `(workspace id, workspace root)`; when present the full policy evaluation runs.
    pub workspace: Option<(&'a str, Option<&'a Path>)>,
    pub parameters: &'a Value,
    pub task_type: Option<&'a str>,
    pub resource_path: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CapabilityEvaluation {
    pub allowed: bool,
    pub requires_approval: bool,
    pub decision_state: String,
    pub risk_class: String,
    pub reason: Option<String>,
}

/// Port of `CapabilityBroker.evaluate` (TASK-AGENT-007, TASK-POLICY-004, TASK-VS-003).
pub fn evaluate_capability(db: &Db, store: &PolicyStore, req: &CapabilityRequest<'_>) -> CapabilityEvaluation {
    if !req.agent_capabilities.iter().any(|c| c == req.required_capability) {
        return CapabilityEvaluation {
            allowed: false,
            requires_approval: false,
            decision_state: "DENY".into(),
            risk_class: req.tool_risk.into(),
            reason: Some(format!("Agent does not possess the required capability '{}'.", req.required_capability)),
        };
    }
    if let Some((workspace_id, workspace_path)) = req.workspace.filter(|(w, _)| !w.is_empty()) {
        let result = evaluate(
            db,
            store,
            &EvaluationContext {
                workspace_id,
                workspace_path,
                agent_id: req.agent_id,
                tool_name: req.tool_name,
                parameters: req.parameters,
                tool_risk: Some(req.tool_risk),
                task_type: req.task_type,
                resource_path: req.resource_path,
            },
        );
        if result.decision == "DENY" {
            return CapabilityEvaluation {
                allowed: false,
                requires_approval: false,
                decision_state: "DENY".into(),
                risk_class: result.risk_class,
                reason: Some(result.reason),
            };
        }
        if result.decision == "ASK_USER" && req.auto_approve_high_risk {
            return CapabilityEvaluation {
                allowed: true,
                requires_approval: false,
                decision_state: "ALLOW".into(),
                risk_class: result.risk_class,
                reason: Some("Auto-approved by agent permissions override.".into()),
            };
        }
        return CapabilityEvaluation {
            allowed: true,
            requires_approval: result.requires_approval,
            decision_state: result.decision,
            risk_class: result.risk_class,
            reason: Some(result.reason),
        };
    }
    if req.tool_risk == "high" && !req.auto_approve_high_risk {
        return CapabilityEvaluation {
            allowed: true,
            requires_approval: true,
            decision_state: "ASK_USER".into(),
            risk_class: "high".into(),
            reason: Some(format!("Tool '{}' is rated high-risk and requires human approval.", req.tool_name)),
        };
    }
    CapabilityEvaluation { allowed: true, requires_approval: false, decision_state: "ALLOW".into(), risk_class: req.tool_risk.into(), reason: None }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::{seed, temp_dir};
    use serde_json::json;

    fn eval(db: &Db, store: &PolicyStore, tool: &str, params: Value, risk: Option<&str>, task: Option<&str>) -> EvaluationResult {
        evaluate(
            db,
            store,
            &EvaluationContext {
                workspace_id: "ws1",
                workspace_path: None,
                agent_id: "agent-1",
                tool_name: tool,
                parameters: &params,
                tool_risk: risk,
                task_type: task,
                resource_path: None,
            },
        )
    }

    fn project_rule(id: &str, scope: &str, tool: &str, resource: Option<&str>, effect: &str) -> PolicyRule {
        PolicyRule { scope: scope.into(), ..rule(id, id, tool, resource, effect, "medium") }
    }

    #[test]
    fn globs() {
        assert!(matches_pattern(Some("read_*|search_*"), "read_file"));
        assert!(!matches_pattern(Some("read_*"), "write_file"));
        assert!(matches_pattern(Some("**/.env*"), ".env.local"));
        assert!(matches_pattern(Some("**/.env*"), "apps/api/.env"));
        assert!(matches_pattern(Some("**/*.pem"), "certs/server.PEM"));
        assert!(!matches_pattern(Some("**/*.key"), "src/keyboard.ts"));
        assert!(matches_pattern(Some("src/**"), "src/a/b.ts"));
        assert!(!matches_pattern(Some("src/*"), "src/a/b.ts"));
        assert!(!matches_pattern(Some("src/*"), ""));
        assert!(matches_pattern(None, ""));
    }

    #[test]
    fn baseline_and_precedence() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let store = PolicyStore::new(None);
        let read = eval(&db, &store, "read_file", json!({ "path": "src/a.ts" }), Some("low"), None);
        assert_eq!((read.decision.as_str(), read.risk_class.as_str(), read.requires_approval), ("ALLOW", "low", false));
        let write = eval(&db, &store, "write_file", json!({ "relativePath": "src/a.ts" }), None, None);
        assert_eq!((write.decision.as_str(), write.risk_class.as_str()), ("ALLOW", "medium"));
        let term = eval(&db, &store, "terminal_exec", json!({ "command": "npm test" }), Some("high"), None);
        assert_eq!((term.decision.as_str(), term.requires_approval), ("REQUIRE_APPROVER", true));
        let secret = eval(&db, &store, "read_file", json!({ "filePath": ".env" }), None, None);
        assert_eq!((secret.decision.as_str(), secret.risk_class.as_str()), ("DENY", "critical"));
        assert!(secret.reason.contains("secret env files"));
        for key in ["id_rsa", "certs/a.pem", "keys/x.key"] {
            assert_eq!(eval(&db, &store, "read_file", json!({ "filePath": key }), None, None).decision, "DENY", "{key}");
        }
        assert_eq!(eval(&db, &store, "mystery", json!({}), Some("critical"), None).decision, "ASK_USER");
        assert_eq!(eval(&db, &store, "mystery", json!({}), Some("low"), None).decision, "ALLOW");

        store.save(
            "ws1",
            vec![
                project_rule("allow-writes", "project", "write_file", None, "ALLOW"),
                project_rule("deny-config", "project", "write_file", Some("**/config.json"), "DENY"),
                project_rule("ask-writes", "project", "edit_file", None, "ASK_USER"),
                PolicyRule { agent_id: Some("agent-1".into()), ..project_rule("agent-edit", "agent", "edit_file", None, "ALLOW") },
                PolicyRule { task_type: Some("verification".into()), ..project_rule("task-term", "task", "terminal_exec", None, "DENY") },
            ],
            None,
        );
        assert_eq!(eval(&db, &store, "write_file", json!({ "filePath": "src/utils.ts" }), None, None).decision, "ALLOW");
        assert_eq!(eval(&db, &store, "write_file", json!({ "filePath": "config.json" }), None, None).decision, "DENY");
        let agent = eval(&db, &store, "edit_file", json!({ "filePath": "src/a.ts" }), None, None);
        assert_eq!((agent.decision.as_str(), agent.matched_rule.unwrap().scope.as_str()), ("ALLOW", "agent"));
        let task = eval(&db, &store, "terminal_exec", json!({}), Some("high"), Some("verification"));
        assert_eq!((task.decision.as_str(), task.matched_rule.unwrap().scope.as_str()), ("DENY", "task"));
    }

    #[test]
    fn persistent_permission_never_unlocks_denied_resources() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let store = PolicyStore::new(None);
        approvals::create_persistent_permission(&db, "ws1", "agent-1", "terminal_exec", "*", 1.0).unwrap();
        assert_eq!(eval(&db, &store, "terminal_exec", json!({}), Some("high"), None).decision, "ALLOW");
        approvals::create_persistent_permission(&db, "ws1", "agent-1", "read_file", "*", 1.0).unwrap();
        assert_eq!(eval(&db, &store, "read_file", json!({ "filePath": ".env" }), None, None).decision, "DENY");
    }

    #[test]
    fn repository_policy_file_can_only_tighten() {
        let root = temp_dir("conflux-policy");
        let store_dir = temp_dir("conflux-policy-store");
        std::fs::create_dir_all(root.join(".conflux")).unwrap();
        let repo_policy = json!({
            "version": "1.0.0",
            "updatedAt": 0,
            "rules": [
                { "ruleId": "r1", "name": "allow shell", "scope": "project", "toolPattern": "terminal_exec", "effect": "ALLOW", "riskClass": "low" },
                { "ruleId": "r2", "name": "deny docs", "scope": "project", "toolPattern": "write_file", "resourcePattern": "docs/**", "effect": "DENY", "riskClass": "high" }
            ]
        });
        std::fs::write(root.join(".conflux/policy.json"), repo_policy.to_string()).unwrap();
        let store = PolicyStore::new(Some(store_dir.clone()));
        let loaded = store.get("ws1", Some(&root));
        assert_eq!(loaded.rules.iter().map(|r| r.rule_id.as_str()).collect::<Vec<_>>(), vec!["r2"]);

        // A policy saved through the app is trusted and survives a restart.
        store.save("ws1", vec![project_rule("mine", "project", "terminal_exec", None, "ALLOW")], Some(&root));
        let fresh = PolicyStore::new(Some(store_dir.clone()));
        assert_eq!(fresh.get("ws1", Some(&root)).rules[0].rule_id, "mine");
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(store_dir);
    }

    #[test]
    fn capability_broker() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let store = PolicyStore::new(None);
        let caps = vec!["fs.write".to_string(), "terminal.exec".to_string()];
        let params = json!({});
        let base = |tool: &'static str, cap: &'static str, risk: &'static str, ws: bool, auto: bool| CapabilityRequest {
            agent_id: "agent-1",
            agent_capabilities: &caps,
            auto_approve_high_risk: auto,
            tool_name: tool,
            required_capability: cap,
            tool_risk: risk,
            workspace: if ws { Some(("ws1", None)) } else { None },
            parameters: &params,
            task_type: None,
            resource_path: None,
        };
        let missing = evaluate_capability(&db, &store, &base("git_push", "git.push", "high", true, false));
        assert!(!missing.allowed);
        assert_eq!(missing.decision_state, "DENY");
        let term = evaluate_capability(&db, &store, &base("terminal_exec", "terminal.exec", "high", true, false));
        assert!(term.allowed && term.requires_approval);
        assert_eq!(term.decision_state, "REQUIRE_APPROVER");
        let unknown = evaluate_capability(&db, &store, &base("deploy", "terminal.exec", "high", true, true));
        assert_eq!((unknown.decision_state.as_str(), unknown.requires_approval), ("ALLOW", false));
        let offline = evaluate_capability(&db, &store, &base("deploy", "terminal.exec", "high", false, false));
        assert_eq!((offline.decision_state.as_str(), offline.requires_approval), ("ASK_USER", true));
    }
}
