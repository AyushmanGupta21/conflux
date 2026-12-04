//! Project Brain: `brain:*` channels (port of `ipc/handlers/brain.ts`, `brain/brainService.ts`,
//! `brain/brainRepository.ts`, `brain/contradictionDetector.ts`).
//!
//! Service API (agent runtime, context engine):
//! - [`create_human_memory`], [`create_verified_memory`], [`create_agent_memory`] — each returns
//!   the memory plus contradictions against the workspace's other active memories,
//! - [`update_memory`], [`supersede_memory`], [`deprecate_memory`], [`check_contradictions`],
//! - [`active_memories_for_context`] — task-relevant memories for context packets.
//!
//! Channels addressed by `memoryId` only act on memories of the open workspace.

pub mod contradictions;
pub mod repo;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use self::contradictions::{detect_all, detect_between, ContradictionReport};
pub use self::repo::{BrainMemory, CreateMemory, Filter, UpdateMemory, KNOWLEDGE_TYPES, SOURCE_TYPES, STATUSES};
use super::checks::{one_of, opt_one_of, required};
use super::workspace::require_active;
use crate::db::Db;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryWithContradictions {
    pub memory: BrainMemory,
    pub potential_contradictions: Vec<ContradictionReport>,
}

fn with_contradictions(db: &Db, memory: BrainMemory) -> rusqlite::Result<MemoryWithContradictions> {
    let active = repo::list(db, &Filter { workspace_id: memory.workspace_id.clone(), status: Some("active".into()), ..Default::default() })?;
    let potential_contradictions =
        active.iter().filter(|o| o.memory_id != memory.memory_id).filter_map(|o| detect_between(&memory, o)).collect();
    Ok(MemoryWithContradictions { memory, potential_contradictions })
}

/// Human-authored memory (TASK-BRAIN-002): source `human`, confidence 1.0 by default.
pub fn create_human_memory(db: &Db, mut input: CreateMemory) -> rusqlite::Result<MemoryWithContradictions> {
    input.source_type = Some("human".into());
    input.confidence = Some(input.confidence.unwrap_or(1.0));
    let memory = repo::create(db, input)?;
    with_contradictions(db, memory)
}

/// Verification-backed memory (TASK-BRAIN-003): source `verified`, confidence 0.95 by default.
pub fn create_verified_memory(
    db: &Db,
    mut input: CreateMemory,
    verification_job_id: Option<&str>,
    git_commit: Option<&str>,
) -> rusqlite::Result<MemoryWithContradictions> {
    let mut metadata = input.metadata.take().unwrap_or_default();
    if let Some(j) = verification_job_id.filter(|s| !s.is_empty()) {
        metadata.insert("verificationJobId".into(), Value::String(j.into()));
    }
    if let Some(g) = git_commit.filter(|s| !s.is_empty()) {
        metadata.insert("gitCommit".into(), Value::String(g.into()));
    }
    input.metadata = Some(metadata);
    input.source_type = Some("verified".into());
    input.confidence = Some(input.confidence.unwrap_or(0.95));
    let memory = repo::create(db, input)?;
    with_contradictions(db, memory)
}

/// Agent-captured memory (TASK-BRAIN-004/005): source `agent`, confidence 0.85 by default,
/// with the run recorded in metadata.
pub fn create_agent_memory(db: &Db, mut input: CreateMemory, agent_id: Option<&str>, run_id: Option<&str>) -> rusqlite::Result<MemoryWithContradictions> {
    let mut metadata = input.metadata.take().unwrap_or_default();
    if let Some(a) = agent_id.filter(|s| !s.is_empty()) {
        metadata.insert("agentId".into(), Value::String(a.into()));
    }
    if let Some(r) = run_id.filter(|s| !s.is_empty()) {
        metadata.insert("runId".into(), Value::String(r.into()));
    }
    input.metadata = Some(metadata);
    input.source_type = Some("agent".into());
    input.confidence = Some(input.confidence.unwrap_or(0.85));
    let memory = repo::create(db, input)?;
    with_contradictions(db, memory)
}

pub fn update_memory(db: &Db, input: UpdateMemory) -> rusqlite::Result<Option<MemoryWithContradictions>> {
    match repo::update(db, input)? {
        Some(m) => Ok(Some(with_contradictions(db, m)?)),
        None => Ok(None),
    }
}

/// Memory supersession (TASK-BRAIN-007): the successor keeps the predecessor's knowledge type.
pub fn supersede_memory(db: &Db, old: &BrainMemory, successor: CreateMemory) -> rusqlite::Result<(BrainMemory, BrainMemory)> {
    repo::supersede(db, old, successor)
}

pub fn deprecate_memory(db: &Db, memory_id: &str, reason: Option<&str>) -> rusqlite::Result<Option<BrainMemory>> {
    repo::deprecate(db, memory_id, reason)
}

/// TASK-BRAIN-006: contradictions among all active memories of a workspace.
pub fn check_contradictions(db: &Db, workspace_id: &str) -> rusqlite::Result<Vec<ContradictionReport>> {
    let active = repo::list(db, &Filter { workspace_id: workspace_id.into(), status: Some("active".into()), ..Default::default() })?;
    Ok(detect_all(&active))
}

/// Context-engine provider: active memories ranked by token overlap with the task, boosted
/// for decisions/architecture/constraints and weighted by confidence.
pub fn active_memories_for_context(db: &Db, workspace_id: &str, task_query: Option<&str>, limit: usize) -> rusqlite::Result<Vec<BrainMemory>> {
    let all = repo::list(db, &Filter { workspace_id: workspace_id.into(), status: Some("active".into()), ..Default::default() })?;
    let Some(query) = task_query.map(str::trim).filter(|q| !q.is_empty()) else {
        return Ok(all.into_iter().take(limit).collect());
    };
    let lower = query.to_lowercase();
    let tokens: Vec<String> = TOKEN.find_iter(&lower).map(|m| m.as_str().to_string()).collect();
    if tokens.is_empty() {
        return Ok(all.into_iter().take(limit).collect());
    }
    let mut scored: Vec<(BrainMemory, f64)> = all
        .into_iter()
        .map(|m| {
            let text = format!(
                "{} {} {} {} {}",
                m.title,
                m.content,
                m.reason.as_deref().unwrap_or(""),
                m.tags.join(" "),
                m.related_files.join(" ")
            )
            .to_lowercase();
            let mut score = tokens.iter().filter(|t| text.contains(t.as_str())).count() as f64;
            score += match m.knowledge_type.as_str() {
                "decision" | "architecture" => 1.5,
                "constraint" => 1.0,
                _ => 0.0,
            };
            score *= m.confidence;
            (m, score)
        })
        .collect();
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    Ok(scored.into_iter().filter(|(_, s)| *s > 0.0).take(limit).map(|(m, _)| m).collect())
}

static TOKEN: once_cell::sync::Lazy<regex::Regex> =
    once_cell::sync::Lazy::new(|| regex::Regex::new(r"\b[a-z0-9_-]{3,}\b").expect("valid regex"));

// ------------------------------------------------------------------ requests

fn confidence_ok(v: Option<f64>) -> IpcResult<()> {
    match v {
        Some(c) if !(0.0..=1.0).contains(&c) => Err(IpcError::invalid("confidence must be between 0 and 1.")),
        _ => Ok(()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateRequest {
    workspace_id: String,
    knowledge_type: String,
    title: String,
    content: String,
    reason: Option<String>,
    source_type: Option<String>,
    source_id: Option<String>,
    confidence: Option<f64>,
    related_files: Option<Vec<String>>,
    tags: Option<Vec<String>>,
    metadata: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemoryRequest {
    memory_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListRequest {
    workspace_id: String,
    knowledge_type: Option<String>,
    source_type: Option<String>,
    status: Option<String>,
    search: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateRequest {
    memory_id: String,
    title: Option<String>,
    content: Option<String>,
    reason: Option<String>,
    related_files: Option<Vec<String>>,
    tags: Option<Vec<String>>,
    metadata: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SupersedeRequest {
    old_memory_id: String,
    title: String,
    content: String,
    reason: Option<String>,
    source_type: Option<String>,
    source_id: Option<String>,
    related_files: Option<Vec<String>>,
    tags: Option<Vec<String>>,
    metadata: Option<Map<String, Value>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeprecateRequest {
    memory_id: String,
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRequest {
    workspace_id: String,
}

#[derive(Serialize)]
struct MemoryOpt {
    memory: Option<BrainMemory>,
}

#[derive(Serialize)]
struct MemoryOne {
    memory: BrainMemory,
}

#[derive(Serialize)]
struct MemoryList {
    memories: Vec<BrainMemory>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Superseded {
    superseded_memory: BrainMemory,
    new_memory: BrainMemory,
}

#[derive(Serialize)]
struct Contradictions {
    contradictions: Vec<ContradictionReport>,
}

/// A memory of the open workspace (`None` when missing or owned by another workspace).
fn memory_in_active_workspace(ctx: &Ctx, memory_id: &str) -> IpcResult<Option<BrainMemory>> {
    let active = ctx.core.workspace.active().ok_or_else(|| IpcError::unauthorized("That workspace is not currently open."))?;
    Ok(repo::get(&ctx.core.db, memory_id)?.filter(|m| m.workspace_id == active.workspace_id))
}

fn not_found(memory_id: &str) -> IpcError {
    IpcError::not_found(format!("Project Brain memory \"{memory_id}\" not found."))
}

pub fn register(r: &mut Registry) {
    r.add("brain:create", |ctx: Ctx, req: CreateRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        one_of("knowledgeType", &req.knowledge_type, &KNOWLEDGE_TYPES)?;
        required("title", &req.title)?;
        required("content", &req.content)?;
        opt_one_of("sourceType", &req.source_type, &SOURCE_TYPES)?;
        confidence_ok(req.confidence)?;
        let ws = require_active(&ctx, &req.workspace_id)?;
        let created = create_human_memory(
            &ctx.core.db,
            CreateMemory {
                workspace_id: ws.workspace_id,
                project_id: Some(ws.project_id),
                knowledge_type: req.knowledge_type,
                title: req.title,
                content: req.content,
                reason: req.reason,
                source_type: req.source_type,
                source_id: req.source_id,
                confidence: req.confidence,
                related_files: req.related_files,
                tags: req.tags,
                metadata: req.metadata,
            },
        )?;
        Ok(created)
    });

    r.add("brain:get", |ctx: Ctx, req: MemoryRequest| async move {
        required("memoryId", &req.memory_id)?;
        Ok(MemoryOpt { memory: memory_in_active_workspace(&ctx, &req.memory_id)? })
    });

    r.add("brain:list", |ctx: Ctx, req: ListRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("knowledgeType", &req.knowledge_type, &KNOWLEDGE_TYPES)?;
        opt_one_of("sourceType", &req.source_type, &SOURCE_TYPES)?;
        opt_one_of("status", &req.status, &STATUSES)?;
        require_active(&ctx, &req.workspace_id)?;
        let filter = Filter {
            workspace_id: req.workspace_id,
            knowledge_type: req.knowledge_type,
            source_type: req.source_type,
            status: req.status,
            search: req.search,
            ..Default::default()
        };
        Ok(MemoryList { memories: repo::list(&ctx.core.db, &filter)? })
    });

    r.add("brain:update", |ctx: Ctx, req: UpdateRequest| async move {
        required("memoryId", &req.memory_id)?;
        memory_in_active_workspace(&ctx, &req.memory_id)?.ok_or_else(|| not_found(&req.memory_id))?;
        let input = UpdateMemory {
            memory_id: req.memory_id.clone(),
            title: req.title,
            content: req.content,
            reason: req.reason,
            related_files: req.related_files,
            tags: req.tags,
            metadata: req.metadata,
        };
        update_memory(&ctx.core.db, input)?.ok_or_else(|| not_found(&req.memory_id))
    });

    r.add("brain:supersede", |ctx: Ctx, req: SupersedeRequest| async move {
        required("oldMemoryId", &req.old_memory_id)?;
        required("title", &req.title)?;
        required("content", &req.content)?;
        opt_one_of("sourceType", &req.source_type, &SOURCE_TYPES)?;
        let old = memory_in_active_workspace(&ctx, &req.old_memory_id)?
            .ok_or_else(|| IpcError::not_found(format!("Memory to supersede \"{}\" not found.", req.old_memory_id)))?;
        let successor = CreateMemory {
            workspace_id: old.workspace_id.clone(),
            project_id: None,
            knowledge_type: old.knowledge_type.clone(),
            title: req.title,
            content: req.content,
            reason: req.reason,
            source_type: req.source_type,
            source_id: req.source_id,
            confidence: None,
            related_files: req.related_files,
            tags: req.tags,
            metadata: req.metadata,
        };
        let (superseded_memory, new_memory) = supersede_memory(&ctx.core.db, &old, successor)?;
        Ok(Superseded { superseded_memory, new_memory })
    });

    r.add("brain:deprecate", |ctx: Ctx, req: DeprecateRequest| async move {
        required("memoryId", &req.memory_id)?;
        memory_in_active_workspace(&ctx, &req.memory_id)?.ok_or_else(|| not_found(&req.memory_id))?;
        let memory = deprecate_memory(&ctx.core.db, &req.memory_id, req.reason.as_deref())?.ok_or_else(|| not_found(&req.memory_id))?;
        Ok(MemoryOne { memory })
    });

    r.add("brain:checkContradictions", |ctx: Ctx, req: WorkspaceRequest| async move {
        required("workspaceId", &req.workspace_id)?;
        require_active(&ctx, &req.workspace_id)?;
        Ok(Contradictions { contradictions: check_contradictions(&ctx.core.db, &req.workspace_id)? })
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::seed;

    fn input(kind: &str, title: &str, content: &str) -> CreateMemory {
        CreateMemory { workspace_id: "ws1".into(), knowledge_type: kind.into(), title: title.into(), content: content.into(), ..Default::default() }
    }

    #[test]
    fn lifecycle_and_contradictions() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        let first = create_human_memory(&db, input("decision", "Database", "We use PostgreSQL for persistence")).unwrap();
        assert_eq!(first.memory.confidence, 1.0);
        assert_eq!(first.memory.project_id, "p1");
        assert!(first.potential_contradictions.is_empty());
        let json = serde_json::to_value(&first).unwrap();
        assert!(json["memory"].get("reason").is_none());
        assert!(json["potentialContradictions"].is_array());

        let second = create_agent_memory(&db, input("decision", "Database", "We use MongoDB for persistence"), Some("agent-1"), Some("run-1")).unwrap();
        assert_eq!(second.memory.source_type, "agent");
        assert_eq!(second.memory.confidence, 0.85);
        assert_eq!(second.memory.metadata["runId"], "run-1");
        assert_eq!(second.potential_contradictions.len(), 1);
        assert_eq!(check_contradictions(&db, "ws1").unwrap().len(), 1);

        let (old, new) = supersede_memory(&db, &second.memory, input("decision", "Database", "PostgreSQL only")).unwrap();
        assert_eq!(old.status, "superseded");
        assert_eq!(old.superseded_by.as_deref(), Some(new.memory_id.as_str()));
        assert_eq!(new.metadata["supersedes"], second.memory.memory_id.as_str());
        assert_eq!(new.confidence, 0.85);

        let dep = deprecate_memory(&db, &first.memory.memory_id, Some("moved")).unwrap().unwrap();
        assert_eq!(dep.status, "deprecated");
        assert_eq!(dep.metadata["deprecationReason"], "moved");

        let updated = update_memory(
            &db,
            UpdateMemory { memory_id: new.memory_id.clone(), tags: Some(vec!["db".into()]), metadata: Some(Map::from_iter([("k".to_string(), Value::from(1))])), ..Default::default() },
        )
        .unwrap()
        .unwrap();
        assert_eq!(updated.memory.tags, vec!["db".to_string()]);
        assert_eq!(updated.memory.metadata["supersedes"], second.memory.memory_id.as_str());
        assert_eq!(updated.memory.metadata["k"], 1);
        assert!(update_memory(&db, UpdateMemory { memory_id: "missing".into(), ..Default::default() }).unwrap().is_none());

        let found = repo::list(&db, &Filter { workspace_id: "ws1".into(), search: Some("ONLY".into()), ..Default::default() }).unwrap();
        assert_eq!(found.len(), 1);
    }

    #[test]
    fn context_ranking_prefers_relevant_decisions() {
        let db = Db::memory().unwrap();
        seed(&db, "C:/p");
        create_human_memory(&db, input("convention", "Tabs", "Indent with tabs")).unwrap();
        create_human_memory(&db, input("decision", "Login flow", "The login page uses OAuth")).unwrap();
        let ranked = active_memories_for_context(&db, "ws1", Some("fix the login test"), 8).unwrap();
        assert_eq!(ranked[0].title, "Login flow");
        assert_eq!(active_memories_for_context(&db, "ws1", None, 1).unwrap().len(), 1);
    }
}
