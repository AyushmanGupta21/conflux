//! Agent tools (port of `agent/toolRegistry.ts` + `agent/zodToJsonSchema.ts`): `read_file`,
//! `write_file`, `search`, `run_command`, `git_status`, `git_diff`, plus the enabled tools of
//! connected MCP servers (`mcp__<server>__<tool>`, the TS registered them into the registry).
//!
//! Inputs are validated here (the TS parsed them with each tool's Zod schema) before any
//! execution; every path goes through `fs::pathsafe`. `run_command` splits its command line
//! with the verification parser (no shell: operators are rejected, not interpreted), runs
//! with `process::agent_env` (no model credentials), a timeout and bounded output.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use serde_json::{json, Map, Value};

use super::provider::ToolDefinition;
use super::supervisor::ProcessSupervisor;
use crate::domains::checks::truncate_chars;
use crate::domains::enterprise::model::ApprovedToolPolicy;
use crate::domains::git::cli as git;
use crate::domains::mcp::types::AgentToolSpec;
use crate::domains::team::TeamSession;
use crate::domains::verification::command::{resolve_program, split_command_line};
use crate::fs::{self as wfs, pathsafe};

pub const SEARCH_SKIP_DIRS: [&str; 5] = [".git", "node_modules", "dist", "out", ".turbo"];
const SEARCH_MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// `list_files` bounds: levels below the folder, and entries returned.
const LIST_MAX_DEPTH: u64 = 5;
const LIST_DEFAULT_DEPTH: u64 = 2;
const LIST_MAX_ENTRIES: u64 = 500;
const LIST_DEFAULT_ENTRIES: u64 = 200;
/// Folders `list_files` never shows (version control and CONFLUX's own data).
const LIST_SKIP_DIRS: [&str; 7] = [".git", ".conflux", "node_modules", "dist", "out", ".turbo", ".svn"];
const COMMAND_MAX_OUTPUT_BYTES: usize = 1024 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS: i64 = 20_000;

#[derive(Debug, Clone, PartialEq)]
pub enum ToolKind {
    ReadFile,
    /// Files and folders under a workspace folder (bounded depth and count).
    ListFiles,
    WriteFile,
    Search,
    RunCommand,
    GitStatus,
    GitDiff,
    /// Team coordination state (only in runs of a workspace linked to a shared project).
    TeamStatus,
    /// Proposes subtasks of the run's shared task (team runs; high risk: a person approves by default).
    TeamPlan,
    /// A short message to another agent, or to everyone on the work item (team runs).
    TeamMessage,
    /// An exact copy of a teammate's shared project files into this workspace (team runs). Run
    /// by the agent runtime itself: per-file policy, claims, approval of files that can run code,
    /// the editor's playback, record and audit.
    TeamSyncProject,
    Mcp { server_id: String, tool_name: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    /// `low | medium | high`
    pub risk: String,
    pub required_capability: String,
    /// JSON Schema shown to the model.
    pub schema: Value,
    pub kind: ToolKind,
}

/// MCP tools, provided by the app (`domains::mcp`) and faked in tests.
#[async_trait]
pub trait ExternalTools: Send + Sync {
    fn list(&self) -> Vec<AgentToolSpec>;
    /// `approved`: a human approved this call in the runtime's approval flow.
    async fn invoke(&self, spec: &AgentToolSpec, input: &Map<String, Value>, workspace_root: &Path, agent_id: &str, approved: bool) -> Result<Value, String>;
}

fn obj(properties: Value, required: &[&str]) -> Value {
    let mut s = json!({ "type": "object", "properties": properties, "additionalProperties": false });
    if !required.is_empty() {
        s["required"] = json!(required);
    }
    s
}

fn builtin(name: &str, description: &str, risk: &str, capability: &str, schema: Value, kind: ToolKind) -> ToolSpec {
    ToolSpec { name: name.into(), description: description.into(), risk: risk.into(), required_capability: capability.into(), schema, kind }
}

/// The built-in tools: the six `zodToJsonSchema` produced schemas for, plus `list_files`.
pub fn builtin_tools() -> Vec<ToolSpec> {
    vec![
        builtin(
            "read_file",
            "Reads the content and modified timestamp of a text file inside the workspace.",
            "low",
            "fs:read",
            obj(json!({ "relativePath": { "type": "string", "minLength": 1 } }), &["relativePath"]),
            ToolKind::ReadFile,
        ),
        builtin(
            "list_files",
            "Lists files and folders inside the workspace (relativePath: a folder, default the workspace root; depth: how many levels, 1-5, default 2). Ignored files (.gitignore, .confluxignore), .git, .conflux and sensitive files such as .env are not listed.",
            "low",
            "fs:read",
            obj(
                json!({
                    "relativePath": { "type": "string" },
                    "depth": { "type": "integer", "minimum": 1, "maximum": LIST_MAX_DEPTH },
                    "maxEntries": { "type": "integer", "minimum": 1, "maximum": LIST_MAX_ENTRIES },
                }),
                &[],
            ),
            ToolKind::ListFiles,
        ),
        builtin(
            "write_file",
            "Writes content to a text file inside the workspace safely.",
            "medium",
            "fs:write",
            obj(json!({ "relativePath": { "type": "string", "minLength": 1 }, "content": { "type": "string" } }), &["relativePath", "content"]),
            ToolKind::WriteFile,
        ),
        builtin(
            "search",
            "Searches text files within the workspace for matching lines.",
            "low",
            "fs:read",
            obj(
                json!({
                    "query": { "type": "string", "minLength": 1 },
                    "relativePath": { "type": "string" },
                    "maxResults": { "type": "integer", "exclusiveMinimum": 0 },
                }),
                &["query"],
            ),
            ToolKind::Search,
        ),
        builtin(
            "run_command",
            "Executes a shell command safely within the workspace boundaries.",
            "high",
            "exec:run",
            obj(
                json!({
                    "command": { "type": "string", "minLength": 1 },
                    "args": { "type": "array", "items": { "type": "string" } },
                    "cwd": { "type": "string" },
                    "timeoutMs": { "type": "integer", "exclusiveMinimum": 0 },
                }),
                &["command"],
            ),
            ToolKind::RunCommand,
        ),
        builtin("git_status", "Retrieves the current Git status of the workspace.", "low", "git:read", obj(json!({}), &[]), ToolKind::GitStatus),
        builtin(
            "git_diff",
            "Retrieves git diff for changes in the workspace.",
            "low",
            "git:read",
            obj(json!({ "relativePath": { "type": "string" }, "cached": { "type": "boolean" } }), &[]),
            ToolKind::GitDiff,
        ),
    ]
}

pub const TEAM_STATUS_TOOL: &str = "team_status";

/// `team_status`: offered only to runs whose workspace is linked to a shared project while
/// signed in (`ToolRegistry::team`). Read-only, so it needs the read capability every agent has.
pub fn team_status_tool() -> ToolSpec {
    builtin(
        TEAM_STATUS_TOOL,
        "Shows your team's agents on every teammate's device: who is working on which task, which files are claimed (being edited), and which tasks are blocked or ready. Use it to coordinate before editing shared files, or after a write was refused because another agent holds the file.",
        "low",
        "fs:read",
        obj(json!({}), &[]),
        ToolKind::TeamStatus,
    )
}

pub const TEAM_APPLY_TOOL: &str = "team_apply_changes";

/// Slice 7: applying a teammate's changeset to this checkout before a team run starts. Never
/// offered to the model: the runtime evaluates it through the broker and the project policy
/// like a tool call, per file (an explicit DENY rule skips the file). It writes files, so it
/// needs `fs:write`. **Medium** risk; **high** for files that can run code here (scripts,
/// manifests, CI and editor tasks: `exec_sensitive`), so by default a person approves those.
pub fn team_apply_tool(exec_sensitive: bool) -> ToolSpec {
    builtin(
        TEAM_APPLY_TOOL,
        "Applies a teammate's shared changes to files in this workspace.",
        if exec_sensitive { "high" } else { "medium" },
        "fs:write",
        obj(json!({ "relativePath": { "type": "string" }, "changesetId": { "type": "string" } }), &["relativePath"]),
        ToolKind::WriteFile,
    )
}

pub const TEAM_PLAN_TOOL: &str = "team_plan";
pub const TEAM_MESSAGE_TOOL: &str = "team_message";

/// `team_plan`: splits the run's shared task into subtasks other agents (on any teammate's
/// device) can take, in order. It writes to the team's shared board, so it is **high risk**:
/// with no policy rule for it, a person approves every call (an explicit project rule can deny
/// it, or allow it). It needs `fs:write`, like any change to the project.
pub fn team_plan_tool() -> ToolSpec {
    builtin(
        TEAM_PLAN_TOOL,
        "Splits your current shared task into subtasks that you and other agents on your team (on any teammate's device) can take, in order. Each subtask can wait on tasks of the project (by task id) or on earlier subtasks of the same list (\"#1\", \"#2\", ...): agents only start a subtask once what it waits on is done. Give each subtask the capabilities doing it takes (required_capabilities), so only agents that have them pick it up: changing files needs fs:write, running commands or tests exec:run, a review only fs:read. At most 10 subtasks per call. A person may have to approve this.",
        "high",
        "fs:write",
        obj(
            json!({
                "subtasks": {
                    "type": "array",
                    "minItems": 1,
                    "maxItems": crate::domains::team::client::MAX_SUBTASKS,
                    "items": obj(
                        json!({
                            "title": { "type": "string", "minLength": 1, "maxLength": 300 },
                            "description": { "type": "string", "maxLength": 4000 },
                            "depends_on": { "type": "array", "maxItems": 10, "items": { "type": "string" }, "description": "Task ids (task_...) or \"#n\" for the n-th subtask of this list." },
                            "required_capabilities": {
                                "type": "array",
                                "maxItems": crate::domains::team::client::MAX_TASK_REQUIREMENTS,
                                "items": { "type": "string", "enum": crate::domains::team::client::TASK_CAPABILITIES },
                                "description": "What an agent needs to do this subtask; omit for any agent.",
                            },
                        }),
                        &["title"],
                    ),
                },
            }),
            &["subtasks"],
        ),
        ToolKind::TeamPlan,
    )
}

/// `team_message`: a short note to another agent (by its id from `team_status`) or to everyone
/// working on the same work item. It leaves the device (secret-redacted, no local paths) and
/// every project member can read it. Medium risk: allowed unless a policy rule says otherwise.
pub fn team_message_tool() -> ToolSpec {
    builtin(
        TEAM_MESSAGE_TOOL,
        "Sends a short message to another agent on your team (to_agent_id from team_status), or to every agent working on the same work item when to_agent_id is omitted. Use it to tell them about a change that affects their task, or to ask a question. Everyone on the project can read it. Prefer tasks and dependencies for coordination; keep messages short and factual.",
        "medium",
        "fs:read",
        obj(
            json!({
                "text": { "type": "string", "minLength": 1, "maxLength": crate::domains::team::MAX_AGENT_MESSAGE },
                "to_agent_id": { "type": "string" },
                "kind": { "type": "string", "enum": ["note", "question", "answer", "dependency_notice"] },
            }),
            &["text"],
        ),
        ToolKind::TeamMessage,
    )
}

pub const TEAM_SYNC_PROJECT_TOOL: &str = "sync_project_from_teammate";

/// `sync_project_from_teammate`: copies the project files a teammate shared ("Share my project
/// files") into this workspace, exactly (verified by sha256; never retyped by the model). It
/// writes files, so it needs `fs:write`; medium risk. Never overwrites local work (a conflict
/// keeps this workspace's file); files that can run code wait for a person's approval.
pub fn team_sync_project_tool() -> ToolSpec {
    builtin(
        TEAM_SYNC_PROJECT_TOOL,
        "Copies the project files a teammate shared into this workspace, exactly as they are on their device (the app copies them, verified by checksum). Use it whenever you are asked to import, sync, pull or get the project or a teammate's code (\"import the project from Bob\"): never retype or regenerate their files yourself. Files that already differ here are kept as conflicts (never overwritten), files that can run code (package.json, scripts, CI) wait for a person's approval, and secrets and build folders are never shared. Give member (a teammate's first name) when several teammates shared their files. Returns a summary of what was copied.",
        "medium",
        "fs:write",
        obj(json!({ "member": { "type": "string", "maxLength": 80, "description": "The teammate whose project files to copy (first name); omit when only one teammate shared." } }), &[]),
        ToolKind::TeamSyncProject,
    )
}

/// The `team_plan` input as subtasks (`#n` → the n-th entry, 1-based).
pub fn plan_input(input: &Map<String, Value>) -> Result<Vec<crate::domains::team::NewSubtask>, String> {
    use crate::domains::team::client::{MAX_SUBTASKS, MAX_TASK_REQUIREMENTS, TASK_CAPABILITIES};
    use crate::domains::team::{DependsOn, NewSubtask};
    let n = TEAM_PLAN_TOOL;
    let Some(Value::Array(items)) = input.get("subtasks") else { return Err(invalid(n, "subtasks must be an array.")) };
    if items.is_empty() || items.len() > MAX_SUBTASKS {
        return Err(invalid(n, &format!("give between 1 and {MAX_SUBTASKS} subtasks.")));
    }
    let mut out = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let Some(item) = item.as_object() else { return Err(invalid(n, "each subtask must be an object.")) };
        if let Some(k) = item.keys().find(|k| !["title", "description", "depends_on", "required_capabilities"].contains(&k.as_str())) {
            return Err(invalid(n, &format!("unknown field {k}.")));
        }
        let title = req_str(n, item, "title", true)?.trim().to_string();
        if title.is_empty() || title.chars().count() > 300 {
            return Err(invalid(n, &format!("subtask {} needs a title of 1 to 300 characters.", i + 1)));
        }
        let description = opt_str(n, item, "description")?.unwrap_or("").to_string();
        if description.chars().count() > 4_000 {
            return Err(invalid(n, &format!("subtask {} has a description over 4000 characters.", i + 1)));
        }
        let mut depends_on = Vec::new();
        for d in opt_str_list(n, item, "depends_on")?.into_iter().take(10) {
            let d = d.trim().to_string();
            if let Some(pos) = d.strip_prefix('#') {
                match pos.parse::<usize>() {
                    Ok(p) if p >= 1 && p <= i => depends_on.push(DependsOn::Earlier(p - 1)),
                    _ => return Err(invalid(n, &format!("subtask {} can only wait on earlier subtasks of the list (#1 to #{i}).", i + 1))),
                }
            } else if crate::domains::team::client::valid_id(&d, "task_") {
                depends_on.push(DependsOn::Task(d));
            } else {
                return Err(invalid(n, &format!("subtask {}: depends_on entries are task ids (task_...) or #n.", i + 1)));
            }
        }
        let mut required_capabilities: Vec<String> = Vec::new();
        for c in opt_str_list(n, item, "required_capabilities")? {
            let c = c.trim().to_string();
            if !TASK_CAPABILITIES.contains(&c.as_str()) {
                return Err(invalid(n, &format!("subtask {}: required_capabilities entries are {}.", i + 1, TASK_CAPABILITIES.join(", "))));
            }
            if !required_capabilities.contains(&c) {
                required_capabilities.push(c);
            }
        }
        if required_capabilities.len() > MAX_TASK_REQUIREMENTS {
            return Err(invalid(n, &format!("subtask {} requires more than {MAX_TASK_REQUIREMENTS} capabilities.", i + 1)));
        }
        required_capabilities.sort();
        out.push(NewSubtask { title, description, depends_on, assignee_agent_id: None, required_capabilities });
    }
    Ok(out)
}

fn mcp_tool(spec: &AgentToolSpec) -> ToolSpec {
    // The TS gave MCP tools `z.any()` (an empty schema); the server's object schema is better.
    let schema = spec.input_schema.clone().filter(|s| s.get("type").and_then(Value::as_str) == Some("object")).unwrap_or_else(|| json!({}));
    ToolSpec {
        name: spec.name.clone(),
        description: spec.description.clone(),
        risk: spec.risk.clone(),
        required_capability: spec.required_capability.clone(),
        schema,
        kind: ToolKind::Mcp { server_id: spec.server_id.clone(), tool_name: spec.tool_name.clone() },
    }
}

#[derive(Clone, Default)]
pub struct ToolRegistry {
    pub external: Option<Arc<dyn ExternalTools>>,
    /// Adds `team_status`, `team_plan` and `team_message` (set per run, for runs that
    /// coordinate with a shared project).
    pub team: bool,
    /// The run's task is already one subtask of planned work: `team_plan` is not offered (open
    /// models re-planned their subtask into copies of the whole plan, live test 2026-11-30).
    pub no_plan: bool,
}

impl ToolRegistry {
    fn team_tools(&self) -> Vec<ToolSpec> {
        let mut tools = vec![team_status_tool(), team_plan_tool(), team_message_tool(), team_sync_project_tool()];
        if self.no_plan {
            tools.retain(|t| t.name != TEAM_PLAN_TOOL);
        }
        tools
    }
}

impl ToolRegistry {
    pub fn all(&self) -> Vec<ToolSpec> {
        let mut tools = builtin_tools();
        if self.team {
            tools.extend(self.team_tools());
        }
        if let Some(ext) = &self.external {
            tools.extend(ext.list().iter().map(mcp_tool));
        }
        tools
    }

    pub fn get(&self, name: &str) -> Option<ToolSpec> {
        if let Some(t) = builtin_tools().into_iter().find(|t| t.name == name) {
            return Some(t);
        }
        if self.team {
            if let Some(t) = self.team_tools().into_iter().find(|t| t.name == name) {
                return Some(t);
            }
        }
        self.external.as_ref()?.list().iter().find(|t| t.name == name).map(mcp_tool)
    }

    pub fn model_definitions(&self) -> Vec<ToolDefinition> {
        self.all().into_iter().map(|t| ToolDefinition { name: t.name, description: t.description, parameters: t.schema }).collect()
    }
}

// ------------------------------------------------------------------ input validation

fn invalid(tool: &str, detail: &str) -> String {
    format!("Invalid input for {tool}: {detail}")
}

fn req_str<'a>(tool: &str, input: &'a Map<String, Value>, key: &str, non_empty: bool) -> Result<&'a str, String> {
    match input.get(key) {
        Some(Value::String(s)) if !non_empty || !s.is_empty() => Ok(s),
        Some(Value::String(_)) => Err(invalid(tool, &format!("{key} must not be empty."))),
        _ => Err(invalid(tool, &format!("{key} must be a string."))),
    }
}

fn opt_str<'a>(tool: &str, input: &'a Map<String, Value>, key: &str) -> Result<Option<&'a str>, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        _ => Err(invalid(tool, &format!("{key} must be a string."))),
    }
}

fn opt_pos_int(tool: &str, input: &Map<String, Value>, key: &str) -> Result<Option<i64>, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() && f.fract() == 0.0 && f > 0.0 => Ok(Some(f as i64)),
            _ => Err(invalid(tool, &format!("{key} must be a positive integer."))),
        },
        _ => Err(invalid(tool, &format!("{key} must be a positive integer."))),
    }
}

fn opt_bool(tool: &str, input: &Map<String, Value>, key: &str) -> Result<Option<bool>, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Bool(b)) => Ok(Some(*b)),
        _ => Err(invalid(tool, &format!("{key} must be a boolean."))),
    }
}

fn opt_str_list(tool: &str, input: &Map<String, Value>, key: &str) -> Result<Vec<String>, String> {
    match input.get(key) {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(items)) => items.iter().map(|v| v.as_str().map(String::from).ok_or_else(|| invalid(tool, &format!("{key} must be an array of strings.")))).collect(),
        _ => Err(invalid(tool, &format!("{key} must be an array of strings."))),
    }
}

/// Validates without executing (the TS `inputSchema.parse`).
pub fn validate_input(tool: &ToolSpec, input: &Map<String, Value>) -> Result<(), String> {
    let n = tool.name.as_str();
    match &tool.kind {
        ToolKind::ReadFile => req_str(n, input, "relativePath", true).map(|_| ()),
        ToolKind::ListFiles => {
            if let Some(k) = input.keys().find(|k| !["relativePath", "depth", "maxEntries"].contains(&k.as_str())) {
                return Err(invalid(n, &format!("unknown field {k}.")));
            }
            opt_str(n, input, "relativePath")?;
            if opt_pos_int(n, input, "depth")?.is_some_and(|d| d as u64 > LIST_MAX_DEPTH) {
                return Err(invalid(n, &format!("depth must be between 1 and {LIST_MAX_DEPTH}.")));
            }
            if opt_pos_int(n, input, "maxEntries")?.is_some_and(|m| m as u64 > LIST_MAX_ENTRIES) {
                return Err(invalid(n, &format!("maxEntries must be between 1 and {LIST_MAX_ENTRIES}.")));
            }
            Ok(())
        }
        ToolKind::WriteFile => {
            req_str(n, input, "relativePath", true)?;
            req_str(n, input, "content", false).map(|_| ())
        }
        ToolKind::Search => {
            req_str(n, input, "query", true)?;
            opt_str(n, input, "relativePath")?;
            opt_pos_int(n, input, "maxResults").map(|_| ())
        }
        ToolKind::RunCommand => {
            req_str(n, input, "command", true)?;
            opt_str_list(n, input, "args")?;
            opt_str(n, input, "cwd")?;
            opt_pos_int(n, input, "timeoutMs").map(|_| ())
        }
        ToolKind::GitStatus | ToolKind::TeamStatus => Ok(()),
        ToolKind::TeamPlan => plan_input(input).map(|_| ()),
        ToolKind::TeamMessage => {
            if let Some(k) = input.keys().find(|k| !["text", "to_agent_id", "kind"].contains(&k.as_str())) {
                return Err(invalid(n, &format!("unknown field {k}.")));
            }
            req_str(n, input, "text", true)?;
            opt_str(n, input, "to_agent_id")?;
            match opt_str(n, input, "kind")? {
                Some(k) if !crate::domains::team::client::MESSAGE_TYPES.contains(&k) => Err(invalid(n, "kind must be note, question, answer or dependency_notice.")),
                _ => Ok(()),
            }
        }
        ToolKind::GitDiff => {
            opt_str(n, input, "relativePath")?;
            opt_bool(n, input, "cached").map(|_| ())
        }
        ToolKind::TeamSyncProject => {
            if let Some(k) = input.keys().find(|k| k.as_str() != "member") {
                return Err(invalid(n, &format!("unknown field {k}.")));
            }
            match opt_str(n, input, "member")? {
                Some(m) if m.chars().count() > 80 => Err(invalid(n, "member must be at most 80 characters.")),
                _ => Ok(()),
            }
        }
        ToolKind::Mcp { .. } => Ok(()),
    }
}

// ------------------------------------------------------------------ execution

pub struct ToolContext<'a> {
    pub workspace_root: &'a Path,
    pub agent_id: &'a str,
    pub run_id: &'a str,
    pub human_approved: bool,
    /// The organisation's approved-tool policy, when one is configured.
    pub org_tools: Option<&'a ApprovedToolPolicy>,
    pub external: Option<&'a Arc<dyn ExternalTools>>,
    pub supervisor: &'a ProcessSupervisor,
    /// The run's team session (runs of a workspace linked to a shared project).
    pub team: Option<&'a TeamSession>,
}

/// `list_files`: what is under `rel` (a folder inside the workspace), `depth` levels down, at
/// most `max` entries, sorted. Follows the workspace's ignore rules (`.gitignore`,
/// `.confluxignore`), never follows links, and never shows version-control or CONFLUX data or
/// files that look sensitive (`.env`, keys, credentials).
pub fn list_files(root: &Path, rel: &str, depth: usize, max: usize) -> Result<Value, String> {
    use crate::domains::context::authorizer::is_sensitive_file;
    let start = pathsafe::resolve_within(root, rel).map_err(|e| e.to_string())?;
    let start_rel = pathsafe::to_relative(root, &start).unwrap_or_default();
    if start_rel.split('/').any(|seg| LIST_SKIP_DIRS.contains(&seg)) {
        return Err(format!("{rel} is not listed (version control or CONFLUX data)."));
    }
    let meta = std::fs::symlink_metadata(&start).map_err(|_| format!("{rel} does not exist in this checkout."))?;
    if !meta.is_dir() {
        return Err(format!("{rel} is not a folder. Use read_file to read a file."));
    }
    let mut builder = ignore::WalkBuilder::new(&start);
    builder
        .hidden(false)
        .parents(false)
        .ignore(true)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .max_depth(Some(depth.clamp(1, LIST_MAX_DEPTH as usize)))
        .add_custom_ignore_filename(".confluxignore");
    // The workspace's own ignore files also apply when listing a folder inside it.
    if start != root {
        for name in [".gitignore", ".confluxignore"] {
            let file = root.join(name);
            if file.is_file() {
                let _ = builder.add_ignore(file);
            }
        }
    }
    builder.filter_entry(|entry| {
        let name = entry.file_name().to_string_lossy();
        if entry.file_type().is_some_and(|t| t.is_dir()) {
            return !LIST_SKIP_DIRS.contains(&name.as_ref());
        }
        true
    });
    let mut entries: Vec<(String, bool, u64)> = Vec::new();
    let mut truncated = false;
    for entry in builder.build() {
        let Ok(entry) = entry else { continue };
        if entry.depth() == 0 {
            continue;
        }
        let Some(file_type) = entry.file_type() else { continue };
        if file_type.is_symlink() {
            continue;
        }
        let Some(path) = pathsafe::to_relative(root, entry.path()).filter(|p| !p.is_empty() && !p.starts_with("..")) else { continue };
        let is_dir = file_type.is_dir();
        if !is_dir && is_sensitive_file(&path) {
            continue;
        }
        if entries.len() >= max {
            truncated = true;
            break;
        }
        let size = if is_dir { 0 } else { entry.metadata().map(|m| m.len()).unwrap_or(0) };
        entries.push((path, is_dir, size));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let list: Vec<Value> = entries
        .into_iter()
        .map(|(path, is_dir, size)| if is_dir { json!({ "path": format!("{path}/"), "type": "folder" }) } else { json!({ "path": path, "type": "file", "size": size }) })
        .collect();
    Ok(json!({ "folder": if start_rel.is_empty() { ".".to_string() } else { start_rel }, "entries": list, "truncated": truncated }))
}

/// The full command line `run_command` executes, for policy checks.
pub fn command_line(input: &Map<String, Value>) -> String {
    let mut line = input.get("command").and_then(Value::as_str).unwrap_or("").to_string();
    if let Some(Value::Array(args)) = input.get("args") {
        for a in args.iter().filter_map(Value::as_str) {
            line.push(' ');
            line.push_str(a);
        }
    }
    line
}

pub async fn execute(tool: &ToolSpec, ctx: &ToolContext<'_>, input: &Map<String, Value>) -> Result<Value, String> {
    validate_input(tool, input)?;
    let root = ctx.workspace_root;
    match &tool.kind {
        ToolKind::ReadFile => {
            let rel = req_str(&tool.name, input, "relativePath", true)?;
            // A file that is not on this disk was never here, as far as this device knows: in a
            // team it may exist on a teammate's checkout only (slice 7). "No longer exists" made
            // an agent conclude it had been deleted and re-create it with a different shape.
            let missing = pathsafe::resolve_within(root, rel).map(|p| std::fs::symlink_metadata(p).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)).unwrap_or(false);
            if missing {
                return Err(if ctx.team.is_some() {
                    format!("{rel} does not exist in this checkout. If a teammate's agent wrote it, its code has not reached this device: do not re-create it from a guess; ask that agent with team_message, or work on something else first.")
                } else {
                    format!("{rel} does not exist in this checkout.")
                });
            }
            let r = wfs::read_text_file(root, rel).map_err(|e| e.message)?;
            Ok(json!({ "content": r.content, "modifiedAt": r.modified_at }))
        }
        ToolKind::ListFiles => {
            let rel = opt_str(&tool.name, input, "relativePath")?.filter(|r| !r.trim().is_empty()).unwrap_or(".").to_string();
            let depth = opt_pos_int(&tool.name, input, "depth")?.map_or(LIST_DEFAULT_DEPTH, |d| d as u64) as usize;
            let max = opt_pos_int(&tool.name, input, "maxEntries")?.map_or(LIST_DEFAULT_ENTRIES, |m| m as u64) as usize;
            let root = root.to_path_buf();
            tokio::task::spawn_blocking(move || list_files(&root, &rel, depth, max)).await.map_err(|e| e.to_string())?
        }
        ToolKind::WriteFile => {
            let rel = req_str(&tool.name, input, "relativePath", true)?;
            let content = req_str(&tool.name, input, "content", false)?;
            let modified_at = wfs::write_text_file(root, rel, content, None).map_err(|e| e.message)?;
            Ok(json!({ "modifiedAt": modified_at }))
        }
        ToolKind::Search => {
            let query = req_str(&tool.name, input, "query", true)?.to_string();
            let start = pathsafe::resolve_within(root, opt_str(&tool.name, input, "relativePath")?.unwrap_or(".")).map_err(|e| e.to_string())?;
            let max = opt_pos_int(&tool.name, input, "maxResults")?.unwrap_or(50) as usize;
            let root = root.to_path_buf();
            let matches = tokio::task::spawn_blocking(move || search(&root, &start, &query, max)).await.map_err(|e| e.to_string())??;
            Ok(json!({ "matches": matches }))
        }
        ToolKind::RunCommand => run_command(tool, ctx, input).await,
        ToolKind::GitStatus => Ok(match git::get_status(root).await {
            Ok(s) => json!({
                "branch": s.current_branch,
                "isClean": s.files.is_empty(),
                "files": s.files.iter().map(|f| json!({ "path": f.path, "status": format!("{}{}", f.status, if f.staged { " (staged)" } else { "" }) })).collect::<Vec<_>>(),
            }),
            Err(_) => json!({ "branch": null, "isClean": true, "files": [] }),
        }),
        ToolKind::GitDiff => {
            let rel = opt_str(&tool.name, input, "relativePath")?.filter(|s| !s.is_empty());
            let cached = opt_bool(&tool.name, input, "cached")?.unwrap_or(false);
            Ok(match git::get_diff(root, rel, cached).await {
                Ok(diff) => json!({ "diff": diff }),
                Err(e) => json!({ "diff": format!("Error generating diff: {e}") }),
            })
        }
        ToolKind::TeamStatus => {
            let team = ctx.team.ok_or_else(|| "team_status is only available in a workspace linked to a shared project.".to_string())?;
            let summary = team.status_for_model().await.map_err(|e| format!("Could not load the team status: {e}"))?;
            Ok(json!({ "team": summary }))
        }
        ToolKind::TeamPlan => {
            let team = ctx.team.ok_or_else(|| "team_plan is only available in a workspace linked to a shared project.".to_string())?;
            let created = team.plan_subtasks(plan_input(input)?).await?;
            Ok(json!({
                "added": created.len(),
                "parentTaskId": team.task.task_id,
                "subtasks": created.iter().map(|t| json!({ "taskId": t.task_id, "title": t.title, "status": t.status })).collect::<Vec<_>>(),
            }))
        }
        ToolKind::TeamMessage => {
            let team = ctx.team.ok_or_else(|| "team_message is only available in a workspace linked to a shared project.".to_string())?;
            let text = req_str(&tool.name, input, "text", true)?;
            let to = opt_str(&tool.name, input, "to_agent_id")?.filter(|s| !s.is_empty());
            let kind = opt_str(&tool.name, input, "kind")?.unwrap_or("note");
            let sent = team.send_message(to, kind, text).await?;
            Ok(json!({
                "sent": true,
                "messageId": sent.message_id,
                "to": sent.to_agent.as_ref().map(|a| a.phrase()).unwrap_or_else(|| "everyone on this work item".into()),
            }))
        }
        // Run by the agent runtime (it needs approvals, events and the run's team session).
        ToolKind::TeamSyncProject => Err(format!("{} is only available in a workspace linked to a shared project.", TEAM_SYNC_PROJECT_TOOL)),
        ToolKind::Mcp { server_id, tool_name } => {
            if let Some(org) = ctx.org_tools {
                let check = crate::domains::enterprise::policy::is_tool_allowed(org, &tool.name, Some(server_id));
                if !check.allowed {
                    return Err(check.reason);
                }
            }
            let ext = ctx.external.ok_or_else(|| format!("MCP tool '{}' is not available.", tool.name))?;
            let spec = ext.list().into_iter().find(|t| &t.server_id == server_id && &t.tool_name == tool_name).ok_or_else(|| format!("MCP tool '{}' is not available.", tool.name))?;
            ext.invoke(&spec, input, root, ctx.agent_id, ctx.human_approved).await
        }
    }
}

fn search(root: &Path, start: &Path, query: &str, max: usize) -> Result<Vec<Value>, String> {
    let root = pathsafe::canonical(root).unwrap_or_else(|_| root.to_path_buf());
    let root = root.as_path();
    let mut matches = Vec::new();
    let mut stack = vec![start.to_path_buf()];
    let mut first = true;
    while let Some(dir) = stack.pop() {
        if matches.len() >= max {
            break;
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) if first => return Err(format!("Could not read directory: {e}")),
            Err(_) => continue,
        };
        first = false;
        let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
        entries.sort_by_key(|e| e.file_name());
        let mut subdirs = Vec::new();
        for entry in entries {
            if matches.len() >= max {
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if SEARCH_SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            let Ok(ft) = entry.file_type() else { continue };
            let path = entry.path();
            if ft.is_dir() {
                subdirs.push(path);
            } else if ft.is_file() {
                if entry.metadata().map(|m| m.len() > SEARCH_MAX_FILE_BYTES).unwrap_or(true) {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&path) else { continue };
                let content = String::from_utf8_lossy(&bytes);
                let rel = pathsafe::to_relative(root, &path).unwrap_or_else(|| name.clone()).replace('\\', "/");
                for (i, line) in content.split('\n').enumerate() {
                    if line.contains(query) {
                        matches.push(json!({ "file": rel, "line": i + 1, "text": truncate_chars(line.trim(), 300) }));
                        if matches.len() >= max {
                            break;
                        }
                    }
                }
            }
        }
        // Depth-first in name order, like the recursive TS walk.
        stack.extend(subdirs.into_iter().rev());
    }
    Ok(matches)
}

async fn run_command(tool: &ToolSpec, ctx: &ToolContext<'_>, input: &Map<String, Value>) -> Result<Value, String> {
    let command = req_str(&tool.name, input, "command", true)?;
    let extra = opt_str_list(&tool.name, input, "args")?;
    let cwd = pathsafe::resolve_within(ctx.workspace_root, opt_str(&tool.name, input, "cwd")?.unwrap_or(".")).map_err(|e| e.to_string())?;
    let timeout_ms = opt_pos_int(&tool.name, input, "timeoutMs")?.unwrap_or(DEFAULT_COMMAND_TIMEOUT_MS);
    if let Some(org) = ctx.org_tools {
        let check = crate::domains::enterprise::policy::is_tool_allowed(org, &command_line(input), None);
        if !check.allowed {
            return Err(check.reason);
        }
    }
    // No shell: the command line is split into argv; explicit `args` are passed verbatim.
    let mut argv = split_command_line(command)?;
    argv.extend(extra);
    let program = match resolve_program(&argv[0], ctx.workspace_root) {
        Ok(p) => p.to_string_lossy().into_owned(),
        Err(e) => return Ok(json!({ "exitCode": -1, "stdout": "", "stderr": format!("\nFailed to start process: {e}") })),
    };
    let out = ctx.supervisor.run(&program, &argv[1..], &cwd, Duration::from_millis(timeout_ms as u64), COMMAND_MAX_OUTPUT_BYTES).await;
    Ok(match out {
        Ok(o) if o.timed_out => json!({ "exitCode": -1, "stdout": "", "stderr": format!("Command timed out after {timeout_ms} ms.") }),
        Ok(o) => {
            let mut stdout = o.stdout;
            if o.truncated {
                stdout.push_str("\n[output truncated]");
            }
            json!({ "exitCode": o.code.unwrap_or(-1), "stdout": stdout, "stderr": o.stderr })
        }
        Err(e) => json!({ "exitCode": -1, "stdout": "", "stderr": format!("\nFailed to start process: {e}") }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::temp_dir;

    fn input(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
    }

    fn ctx<'a>(root: &'a Path, sup: &'a ProcessSupervisor) -> ToolContext<'a> {
        ToolContext { workspace_root: root, agent_id: "agent-1", run_id: "run-1", human_approved: true, org_tools: None, external: None, supervisor: sup, team: None }
    }

    #[test]
    fn registry_metadata_and_schemas() {
        let reg = ToolRegistry::default();
        let names: Vec<String> = reg.all().into_iter().map(|t| t.name).collect();
        assert_eq!(names, ["read_file", "list_files", "write_file", "search", "run_command", "git_status", "git_diff"]);
        let run = reg.get("run_command").unwrap();
        assert_eq!((run.risk.as_str(), run.required_capability.as_str()), ("high", "exec:run"));
        assert_eq!(reg.get("write_file").unwrap().risk, "medium");
        for def in reg.model_definitions() {
            assert_eq!(def.parameters["type"], "object", "{}", def.name);
            assert_eq!(def.parameters["additionalProperties"], false);
        }
        assert_eq!(reg.get("read_file").unwrap().schema["required"], json!(["relativePath"]));
        assert!(reg.get("git_status").unwrap().schema.get("required").is_none());
        assert!(reg.get("nope").is_none());
    }

    #[test]
    fn inputs_are_validated() {
        let reg = ToolRegistry::default();
        let rf = reg.get("read_file").unwrap();
        assert!(validate_input(&rf, &input(json!({ "relativePath": "a" }))).is_ok());
        assert!(validate_input(&rf, &input(json!({ "relativePath": "" }))).is_err());
        assert!(validate_input(&rf, &input(json!({}))).is_err());
        let rc = reg.get("run_command").unwrap();
        assert!(validate_input(&rc, &input(json!({ "command": "git", "args": ["status"], "timeoutMs": 1000.0 }))).is_ok());
        assert!(validate_input(&rc, &input(json!({ "command": "git", "args": [1] }))).is_err());
        assert!(validate_input(&rc, &input(json!({ "command": "git", "timeoutMs": 0 }))).is_err());
        assert!(validate_input(&reg.get("write_file").unwrap(), &input(json!({ "relativePath": "a" }))).is_err());
    }

    #[tokio::test]
    async fn team_status_is_offered_only_to_team_runs() {
        assert!(ToolRegistry::default().get(TEAM_STATUS_TOOL).is_none());
        let team = ToolRegistry { team: true, ..Default::default() };
        let names: Vec<String> = team.all().into_iter().map(|t| t.name).collect();
        assert_eq!(names, ["read_file", "list_files", "write_file", "search", "run_command", "git_status", "git_diff", "team_status", "team_plan", "team_message", "sync_project_from_teammate"]);
        // Copying a teammate's project files writes files (medium risk); the runtime performs it.
        let sync = team.get(TEAM_SYNC_PROJECT_TOOL).unwrap();
        assert_eq!((sync.risk.as_str(), sync.required_capability.as_str(), &sync.kind), ("medium", "fs:write", &ToolKind::TeamSyncProject));
        assert!(sync.description.contains("never retype or regenerate their files yourself"));
        assert!(validate_input(&sync, &input(json!({}))).is_ok() && validate_input(&sync, &input(json!({ "member": "Bob" }))).is_ok());
        assert!(validate_input(&sync, &input(json!({ "member": 3 }))).is_err());
        assert!(validate_input(&sync, &input(json!({ "member": "Bob", "path": "x" }))).is_err());
        assert!(validate_input(&sync, &input(json!({ "member": "x".repeat(81) }))).is_err());
        assert!(ToolRegistry::default().get(TEAM_SYNC_PROJECT_TOOL).is_none());
        let spec = team.get(TEAM_STATUS_TOOL).unwrap();
        assert_eq!((spec.risk.as_str(), spec.required_capability.as_str()), ("low", "fs:read"));
        assert_eq!(spec.schema["additionalProperties"], false);
        // Writing to the shared board is high risk (a person approves by default); a message is medium.
        let plan = team.get(TEAM_PLAN_TOOL).unwrap();
        assert_eq!((plan.risk.as_str(), plan.required_capability.as_str()), ("high", "fs:write"));
        let message = team.get(TEAM_MESSAGE_TOOL).unwrap();
        assert_eq!((message.risk.as_str(), message.required_capability.as_str()), ("medium", "fs:read"));
        assert!(ToolRegistry::default().get(TEAM_PLAN_TOOL).is_none() && ToolRegistry::default().get(TEAM_MESSAGE_TOOL).is_none());
        // Plans are parsed strictly: earlier positions or task ids only.
        let ok = plan_input(&input(json!({ "subtasks": [{ "title": "A" }, { "title": "B", "depends_on": ["#1", "task_01ARZ3NDEKTSV4RRFFQ69G5FAV"] }] }))).unwrap();
        assert_eq!(ok[1].depends_on.len(), 2);
        for bad in [
            json!({ "subtasks": [] }),
            json!({ "subtasks": [{ "title": "A", "depends_on": ["#1"] }] }),
            json!({ "subtasks": [{ "title": "A", "depends_on": ["task_../x"] }] }),
            json!({ "subtasks": [{ "title": " " }] }),
            json!({ "subtasks": [{ "title": "A", "extra": 1 }] }),
        ] {
            assert!(plan_input(&input(bad.clone())).is_err(), "{bad}");
        }
        assert!(validate_input(&message, &input(json!({ "text": "hi", "kind": "order" }))).is_err());
        assert!(validate_input(&message, &input(json!({ "text": "hi", "from_agent_id": "agt_x" }))).is_err());
        // Without a team session it errors rather than pretending.
        let root = temp_dir("conflux-tools-team");
        let sup = ProcessSupervisor::default();
        let err = execute(&spec, &ctx(&root, &sup), &input(json!({}))).await.unwrap_err();
        assert!(err.contains("only available in a workspace linked to a shared project"), "{err}");
    }

    #[tokio::test]
    async fn file_tools_stay_inside_the_workspace() {
        let root = temp_dir("conflux-tools");
        let sup = ProcessSupervisor::default();
        let reg = ToolRegistry::default();
        let c = ctx(&root, &sup);
        execute(&reg.get("write_file").unwrap(), &c, &input(json!({ "relativePath": "src/a.ts", "content": "export const answer = 42;\n" }))).await.unwrap();
        let read = execute(&reg.get("read_file").unwrap(), &c, &input(json!({ "relativePath": "src/a.ts" }))).await.unwrap();
        assert_eq!(read["content"], "export const answer = 42;\n");
        assert!(read["modifiedAt"].as_f64().unwrap() > 0.0);
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join("node_modules/x.js"), "answer").unwrap();
        let found = execute(&reg.get("search").unwrap(), &c, &input(json!({ "query": "answer" }))).await.unwrap();
        assert_eq!(found["matches"], json!([{ "file": "src/a.ts", "line": 1, "text": "export const answer = 42;" }]));
        for escape in ["../outside.txt", "..\\outside.txt", "C:/Windows/win.ini"] {
            assert!(execute(&reg.get("read_file").unwrap(), &c, &input(json!({ "relativePath": escape }))).await.is_err(), "{escape}");
            assert!(execute(&reg.get("write_file").unwrap(), &c, &input(json!({ "relativePath": escape, "content": "x" }))).await.is_err(), "{escape}");
        }
        assert!(execute(&reg.get("run_command").unwrap(), &c, &input(json!({ "command": "git", "cwd": ".." }))).await.is_err());
    }

    #[tokio::test]
    async fn run_command_uses_argv_without_a_shell() {
        let root = temp_dir("conflux-tools-cmd");
        let sup = ProcessSupervisor::default();
        let reg = ToolRegistry::default();
        let rc = reg.get("run_command").unwrap();
        let c = ctx(&root, &sup);
        let out = execute(&rc, &c, &input(json!({ "command": "git --version" }))).await.unwrap();
        assert_eq!(out["exitCode"], 0);
        assert!(out["stdout"].as_str().unwrap().starts_with("git version"));
        let out = execute(&rc, &c, &input(json!({ "command": "git", "args": ["--version"] }))).await.unwrap();
        assert_eq!(out["exitCode"], 0);
        // Shell operators are refused, not interpreted.
        assert!(execute(&rc, &c, &input(json!({ "command": "git --version && whoami" }))).await.is_err());
        let missing = execute(&rc, &c, &input(json!({ "command": "definitely-not-a-real-program-xyz" }))).await.unwrap();
        assert_eq!(missing["exitCode"], -1);
        assert!(missing["stderr"].as_str().unwrap().contains("Failed to start process"));
        // Blocked by the organisation's tool policy.
        let org = ApprovedToolPolicy { blocked_shell_commands: vec!["--version".into()], ..Default::default() };
        let c2 = ToolContext { org_tools: Some(&org), ..ctx(&root, &sup) };
        assert!(execute(&rc, &c2, &input(json!({ "command": "git", "args": ["--version"] }))).await.unwrap_err().contains("prohibited command"));
        assert_eq!(sup.active_count(), 0);
    }

    #[tokio::test]
    async fn list_files_is_bounded_confined_and_hides_ignored_and_sensitive_files() {
        let root = temp_dir("conflux-tools-list");
        for (path, text) in [
            ("src/a.ts", "a"),
            ("src/deep/b.ts", "b"),
            ("src/deep/deeper/c.ts", "c"),
            (".env", "API_KEY=x"),
            ("config/credentials.json", "{}"),
            ("build/out.js", "x"),
            (".git/HEAD", "ref"),
            (".conflux/state.json", "{}"),
            ("node_modules/x/index.js", "x"),
            ("README.md", "hi"),
        ] {
            let p = root.join(path);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        std::fs::write(root.join(".gitignore"), "build/\n").unwrap();
        let sup = ProcessSupervisor::default();
        let reg = ToolRegistry::default();
        let tool = reg.get("list_files").unwrap();
        assert_eq!((tool.risk.as_str(), tool.required_capability.as_str()), ("low", "fs:read"));
        let c = ctx(&root, &sup);
        let paths = |v: &Value| v["entries"].as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap().to_string()).collect::<Vec<_>>();

        let all = execute(&tool, &c, &input(json!({}))).await.unwrap();
        assert_eq!(all["folder"], ".");
        assert_eq!(paths(&all), [".gitignore", "README.md", "config/", "src/", "src/a.ts", "src/deep/"], "two levels by default; ignored, sensitive, .git and .conflux are hidden");
        assert_eq!(all["truncated"], false);
        assert_eq!(all["entries"][4], json!({ "path": "src/a.ts", "type": "file", "size": 1 }));

        let deep = execute(&tool, &c, &input(json!({ "relativePath": "src", "depth": 5 }))).await.unwrap();
        assert_eq!(deep["folder"], "src");
        assert_eq!(paths(&deep), ["src/a.ts", "src/deep/", "src/deep/b.ts", "src/deep/deeper/", "src/deep/deeper/c.ts"]);
        let few = execute(&tool, &c, &input(json!({ "relativePath": "src", "depth": 5, "maxEntries": 2 }))).await.unwrap();
        assert_eq!((few["entries"].as_array().unwrap().len(), few["truncated"].as_bool()), (2, Some(true)));
        // The workspace's .gitignore applies inside a folder too.
        std::fs::create_dir_all(root.join("src/build")).unwrap();
        std::fs::write(root.join("src/build/gen.js"), "x").unwrap();
        assert!(!paths(&execute(&tool, &c, &input(json!({ "relativePath": "src", "depth": 5 }))).await.unwrap()).iter().any(|p| p.contains("build")));

        // Confined and bounded: no escape, no .git, no files, no unbounded depth.
        for bad in [json!({ "relativePath": "../" }), json!({ "relativePath": ".git" }), json!({ "relativePath": "README.md" }), json!({ "depth": 6 }), json!({ "maxEntries": 501 }), json!({ "depth": 0 }), json!({ "recursive": true })] {
            assert!(execute(&tool, &c, &input(bad.clone())).await.is_err(), "{bad}");
        }
    }
}
