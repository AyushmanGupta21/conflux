//! Built-in context sources (port of `context/contextSourceRegistry.ts`, TASK-CONTEXT-020):
//! task, files (open editor tabs), git, project instructions, dependencies, latest
//! verification, Project Brain, external integrations and MCP tools — collected in that order.
//! File reads go through the workspace boundary check (`fs::read_text_file`).

use std::path::Path;

use serde_json::{json, Map, Value};

use super::{build_item, ContextItem, ContextRequest, ContextState, TrustLevel};
use crate::db::Db;
use crate::domains::checks::truncate_chars;
use crate::domains::git::cli::StatusResult;
use crate::domains::{brain, coordination::repo as coord, verification::service as verification};
use crate::fs;

pub const INSTRUCTION_FILES: [&str; 4] = ["CONFLUX.md", "AGENTS.md", "CLAUDE.md", "README.md"];
const BRAIN_FILES: [&str; 3] = [".conflux/brain/decisions.md", ".conflux/brain/architecture.md", ".conflux/decisions.md"];

#[derive(Debug, Clone, Default)]
pub struct TaskRow {
    pub task_id: String,
    pub title: String,
    pub description: String,
    pub status: String,
    pub assigned_agent_id: Option<String>,
}

pub fn load_task(db: &Db, task_id: &str) -> Option<TaskRow> {
    use rusqlite::OptionalExtension;
    db.with(|c| {
        c.query_row("SELECT task_id, title, description, status, assigned_agent_id FROM tasks WHERE task_id = ?1", [task_id], |r| {
            Ok(TaskRow { task_id: r.get(0)?, title: r.get(1)?, description: r.get(2)?, status: r.get(3)?, assigned_agent_id: r.get(4)? })
        })
        .optional()
    })
    .ok()
    .flatten()
}

/// Open tabs and the active tab from the persisted editor state.
#[derive(Debug, Clone, Default)]
pub struct EditorSnapshot {
    pub open_tabs: Vec<String>,
    pub active: Option<String>,
}

pub fn load_editor(db: &Db, workspace_id: &str) -> EditorSnapshot {
    use rusqlite::OptionalExtension;
    let raw: Option<String> = db
        .with(|c| c.query_row("SELECT state_json FROM workspace_editor_state WHERE workspace_id = ?1", [workspace_id], |r| r.get(0)).optional())
        .ok()
        .flatten();
    let Some(state) = raw.and_then(|r| serde_json::from_str::<Value>(&r).ok()) else { return EditorSnapshot::default() };
    let open_tabs = state
        .get("openTabs")
        .and_then(Value::as_array)
        .map(|tabs| tabs.iter().filter_map(|t| t.get("relativePath").and_then(Value::as_str).map(str::to_string)).collect())
        .unwrap_or_default();
    EditorSnapshot { open_tabs, active: state.get("activeRelativePath").and_then(Value::as_str).map(str::to_string) }
}

fn meta(v: Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

pub fn task(task: Option<&TaskRow>) -> Vec<ContextItem> {
    let Some(t) = task else { return Vec::new() };
    let content = format!(
        "Task: {}\nDescription: {}\nStatus: {}\nAssigned Agent: {}",
        t.title,
        t.description,
        t.status,
        t.assigned_agent_id.as_deref().unwrap_or("none")
    );
    let mut item = build_item(&format!("task-{}", t.task_id), &format!("Active Task: {}", t.title), &content, "task-source", "task", TrustLevel::Trusted, None, 1.0);
    item.metadata = meta(json!({ "taskId": t.task_id, "status": t.status }));
    vec![item]
}

pub fn files(state: &ContextState, req: &ContextRequest, editor: &EditorSnapshot) -> Vec<ContextItem> {
    let sub_key = format!("{}|{}", editor.open_tabs.join("\u{1f}"), editor.active.as_deref().unwrap_or(""));
    if let Some(hit) = state.cache.lock().get(&req.workspace_id, "files-source", &sub_key) {
        return hit;
    }
    let max = req.budget.max_file_size_bytes.unwrap_or(12_000);
    let mut items = Vec::new();
    for rel in &editor.open_tabs {
        let Ok(file) = fs::read_text_file(&req.workspace_root, rel) else { continue };
        let is_active = editor.active.as_deref() == Some(rel.as_str());
        let length = file.content.chars().count();
        let truncated = length > max;
        let snippet = truncate_chars(&file.content, max);
        let content = if truncated { format!("{snippet}\n... [Truncated {} bytes]", length - max) } else { snippet.to_string() };
        let title = format!("File: {rel}{}", if is_active { " (Active Editor)" } else { "" });
        let mut item = build_item(&format!("file-{rel}"), &title, &content, "files-source", "files", TrustLevel::Internal, Some(rel), if is_active { 0.95 } else { 0.75 });
        item.metadata = meta(json!({ "relativePath": rel, "isActive": is_active, "isTruncated": truncated, "originalLength": length }));
        items.push(item);
    }
    state.cache.lock().set(&req.workspace_id, "files-source", &sub_key, items.clone(), None);
    items
}

/// `status` is `None` when the workspace is not a git repository (or git failed).
pub fn git(status: Option<&StatusResult>) -> Vec<ContextItem> {
    let Some(s) = status else { return Vec::new() };
    let modified: Vec<String> = s.files.iter().map(|f| f.path.clone()).collect();
    let content = format!(
        "Branch: {}\nWorking Tree: {}\nModified Files: {}",
        s.current_branch.as_deref().unwrap_or("detached"),
        if modified.is_empty() { "Clean" } else { "Modified" },
        if modified.is_empty() { "none".to_string() } else { modified.join(", ") }
    );
    let mut item = build_item("git-status", "Git Repository State", &content, "git-source", "git", TrustLevel::Internal, None, 0.7);
    item.metadata = meta(json!({
        "branch": s.current_branch,
        "isClean": modified.is_empty(),
        "modifiedCount": modified.len(),
        "modifiedFiles": modified,
    }));
    vec![item]
}

/// First non-blank instruction file, truncated to `max_chars`.
pub fn first_instruction_file(root: &Path, max_chars: usize) -> Option<(String, String)> {
    INSTRUCTION_FILES.iter().find_map(|name| {
        let file = fs::read_text_file(root, name).ok()?;
        (!file.content.trim().is_empty()).then(|| (name.to_string(), truncate_chars(&file.content, max_chars).to_string()))
    })
}

pub fn project_state(req: &ContextRequest) -> Vec<ContextItem> {
    let max = req.budget.max_instruction_bytes.unwrap_or(10_000);
    let Some((name, content)) = first_instruction_file(&req.workspace_root, max) else { return Vec::new() };
    let mut item = build_item(
        &format!("instructions-{name}"),
        &format!("Project Guidelines ({name})"),
        &content,
        "project-state-source",
        "project_state",
        TrustLevel::Trusted,
        Some(&name),
        0.95,
    );
    item.metadata = meta(json!({ "filename": name }));
    vec![item]
}

pub fn dependencies(db: &Db, req: &ContextRequest) -> Vec<ContextItem> {
    let upstream = coord::dependencies_by_target(db, &req.project_id, "task", &req.task_id).unwrap_or_default();
    let downstream = coord::dependencies_by_source(db, &req.project_id, "task", &req.task_id).unwrap_or_default();
    if upstream.is_empty() && downstream.is_empty() {
        return Vec::new();
    }
    let mut lines = vec!["Task Dependencies:".to_string()];
    if !upstream.is_empty() {
        lines.push("  Upstream Blockers:".into());
        lines.extend(upstream.iter().map(|d| format!("    - {} [{}] ({}, status: {})", d.source_type, d.source_id, d.dependency_type, d.status)));
    }
    if !downstream.is_empty() {
        lines.push("  Downstream Dependents:".into());
        lines.extend(downstream.iter().map(|d| format!("    - {} [{}] ({}, status: {})", d.target_type, d.target_id, d.dependency_type, d.status)));
    }
    let mut item = build_item(
        &format!("dependencies-task-{}", req.task_id),
        "Task Dependencies",
        &lines.join("\n"),
        "dependencies-source",
        "dependencies",
        TrustLevel::Internal,
        None,
        0.85,
    );
    item.metadata = meta(json!({ "upstreamCount": upstream.len(), "downstreamCount": downstream.len() }));
    vec![item]
}

pub fn verification(db: &Db, req: &ContextRequest) -> Vec<ContextItem> {
    let Ok(Some(latest)) = verification::get_latest(db, &req.workspace_id, &req.workspace_root) else { return Vec::new() };
    let content = format!(
        "Verification Run: {}\nCommand: {}\nStatus: {}\nExit Code: {}\nOutput Diagnostics:\n{}",
        latest.task_type,
        latest.command,
        latest.status,
        latest.exit_code.map(|c| c.to_string()).unwrap_or_else(|| "running".into()),
        truncate_chars(&latest.output, 4000)
    );
    let mut item = build_item(
        &format!("verification-{}", latest.job_id),
        &format!("Verification Diagnostics ({}: {})", latest.task_type, latest.status),
        &content,
        "verification-source",
        "verification",
        TrustLevel::Internal,
        None,
        if latest.status == "failed" { 0.9 } else { 0.6 },
    );
    item.metadata = meta(json!({ "jobId": latest.job_id, "taskType": latest.task_type, "status": latest.status, "exitCode": latest.exit_code }));
    vec![item]
}

pub fn brain_memories(db: &Db, req: &ContextRequest, task: Option<&TaskRow>) -> Vec<ContextItem> {
    let query = req
        .task_description
        .clone()
        .filter(|s| !s.is_empty())
        .or_else(|| req.query.clone().filter(|s| !s.is_empty()))
        .or_else(|| task.map(|t| format!("{} {}", t.title, t.description)));
    let memories = brain::active_memories_for_context(db, &req.workspace_id, query.as_deref(), 8).unwrap_or_default();
    let items: Vec<ContextItem> = memories
        .iter()
        .map(|m| {
            let mut content = format!("[{}] {}\n{}", m.knowledge_type.to_uppercase(), m.title, m.content);
            if let Some(r) = &m.reason {
                content.push_str(&format!("\nReason: {r}"));
            }
            if !m.related_files.is_empty() {
                content.push_str(&format!("\nRelated Files: {}", m.related_files.join(", ")));
            }
            let mut item = build_item(
                &format!("brain-mem-{}", m.memory_id),
                &format!("Project Brain: [{}] {}", m.knowledge_type, m.title),
                &content,
                "brain-source",
                "brain",
                TrustLevel::Trusted,
                m.related_files.first().map(String::as_str),
                (0.7 + m.confidence * 0.3).min(1.0),
            );
            item.metadata = meta(json!({ "memoryId": m.memory_id, "knowledgeType": m.knowledge_type, "sourceType": m.source_type, "confidence": m.confidence }));
            item
        })
        .collect();
    if !items.is_empty() {
        return items;
    }
    for rel in BRAIN_FILES {
        let Ok(file) = fs::read_text_file(&req.workspace_root, rel) else { continue };
        if file.content.trim().is_empty() {
            continue;
        }
        let mut item = build_item(
            &format!("brain-{}", rel.replace(['/', '\\'], "_")),
            &format!("Project Brain: {rel}"),
            truncate_chars(&file.content, 8000),
            "brain-source",
            "brain",
            TrustLevel::Trusted,
            Some(rel),
            0.9,
        );
        item.metadata = meta(json!({ "relativePath": rel }));
        return vec![item];
    }
    Vec::new()
}

pub fn external(state: &ContextState, req: &ContextRequest) -> Vec<ContextItem> {
    let payloads = state.external.read().get(&req.workspace_id).cloned().unwrap_or_default();
    payloads
        .iter()
        .enumerate()
        .map(|(i, p)| {
            let mut item = build_item(&format!("ext-{}-{i}", req.workspace_id), &p.title, &p.content, "external-source", "external", TrustLevel::External, p.uri.as_deref(), 0.5);
            item.metadata = meta(json!({ "uri": p.uri }));
            item
        })
        .collect()
}

pub fn mcp(state: &ContextState, req: &ContextRequest) -> Vec<ContextItem> {
    let tools = state.mcp_tools.read().get(&req.workspace_id).cloned().unwrap_or_default();
    if tools.is_empty() {
        return Vec::new();
    }
    let mut lines = vec!["Available MCP Tools:".to_string()];
    lines.extend(tools.iter().map(|t| format!("  - {} (server: {}): {}", t.name, t.server_id, t.description)));
    let mut item = build_item(
        &format!("mcp-tools-{}", req.workspace_id),
        "Model Context Protocol (MCP) Tools",
        &lines.join("\n"),
        "mcp-source",
        "mcp",
        TrustLevel::External,
        None,
        0.65,
    );
    item.metadata = meta(json!({ "toolCount": tools.len() }));
    vec![item]
}
