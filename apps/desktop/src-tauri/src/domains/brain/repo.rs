//! `project_brain` repository (port of `brain/brainRepository.ts`).

use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;
use serde_json::{Map, Value};

use crate::db::{now_ms, Db};
use crate::domains::checks::{parse_object, parse_string_list, project_id_for_workspace};

pub const KNOWLEDGE_TYPES: [&str; 7] = ["decision", "constraint", "convention", "risk", "dependency", "architecture", "recent_change"];
pub const SOURCE_TYPES: [&str; 5] = ["human", "verified", "agent", "observed", "external"];
pub const STATUSES: [&str; 4] = ["active", "superseded", "deprecated", "disputed"];

/// Mirrors `brainMemorySchema` (empty optional columns are omitted like the TS mapper).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BrainMemory {
    pub memory_id: String,
    pub project_id: String,
    pub workspace_id: String,
    pub knowledge_type: String,
    pub title: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub source_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    pub confidence: f64,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub superseded_by: Option<String>,
    pub related_files: Vec<String>,
    pub tags: Vec<String>,
    pub metadata: Value,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct CreateMemory {
    pub workspace_id: String,
    pub project_id: Option<String>,
    pub knowledge_type: String,
    pub title: String,
    pub content: String,
    pub reason: Option<String>,
    pub source_type: Option<String>,
    pub source_id: Option<String>,
    pub confidence: Option<f64>,
    pub related_files: Option<Vec<String>>,
    pub tags: Option<Vec<String>>,
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateMemory {
    pub memory_id: String,
    pub title: Option<String>,
    pub content: Option<String>,
    pub reason: Option<String>,
    pub related_files: Option<Vec<String>>,
    pub tags: Option<Vec<String>>,
    pub metadata: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, Default)]
pub struct Filter {
    pub workspace_id: String,
    pub project_id: Option<String>,
    pub knowledge_type: Option<String>,
    pub source_type: Option<String>,
    pub status: Option<String>,
    pub search: Option<String>,
    pub limit: Option<i64>,
}

fn non_empty(v: Option<String>) -> Option<String> {
    v.filter(|s| !s.is_empty())
}

fn row_to_memory(r: &Row<'_>) -> rusqlite::Result<BrainMemory> {
    Ok(BrainMemory {
        memory_id: r.get("memory_id")?,
        project_id: r.get("project_id")?,
        workspace_id: r.get("workspace_id")?,
        knowledge_type: r.get("knowledge_type")?,
        title: r.get("title")?,
        content: r.get("content")?,
        reason: non_empty(r.get("reason")?),
        source_type: r.get("source_type")?,
        source_id: non_empty(r.get("source_id")?),
        confidence: r.get("confidence")?,
        status: r.get("status")?,
        superseded_by: non_empty(r.get("superseded_by")?),
        related_files: parse_string_list(&r.get::<_, String>("related_files_json")?),
        tags: parse_string_list(&r.get::<_, String>("tags_json")?),
        metadata: parse_object(&r.get::<_, String>("metadata_json")?),
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

fn json_list(v: &[String]) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "[]".into())
}

fn insert(c: &rusqlite::Connection, m: &BrainMemory) -> rusqlite::Result<()> {
    c.execute(
        "INSERT INTO project_brain (memory_id, project_id, workspace_id, knowledge_type, title, content, reason, source_type,
           source_id, confidence, status, superseded_by, related_files_json, tags_json, metadata_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)",
        params![
            m.memory_id,
            m.project_id,
            m.workspace_id,
            m.knowledge_type,
            m.title,
            m.content,
            m.reason,
            m.source_type,
            m.source_id,
            m.confidence,
            m.status,
            m.superseded_by,
            json_list(&m.related_files),
            json_list(&m.tags),
            m.metadata.to_string(),
            m.created_at,
            m.updated_at
        ],
    )?;
    Ok(())
}

pub fn create(db: &Db, input: CreateMemory) -> rusqlite::Result<BrainMemory> {
    let now = now_ms();
    let project_id = match non_empty(input.project_id) {
        Some(p) => p,
        None => project_id_for_workspace(db, &input.workspace_id)?,
    };
    let source_type = input.source_type.unwrap_or_else(|| "human".into());
    let default_confidence = match source_type.as_str() {
        "human" => 1.0,
        "verified" => 0.95,
        _ => 0.85,
    };
    let memory = BrainMemory {
        memory_id: format!("brain-{}", uuid::Uuid::new_v4()),
        project_id,
        workspace_id: input.workspace_id,
        knowledge_type: input.knowledge_type,
        title: input.title,
        content: input.content,
        reason: non_empty(input.reason),
        source_type,
        source_id: non_empty(input.source_id),
        confidence: input.confidence.unwrap_or(default_confidence),
        status: "active".into(),
        superseded_by: None,
        related_files: input.related_files.unwrap_or_default(),
        tags: input.tags.unwrap_or_default(),
        metadata: Value::Object(input.metadata.unwrap_or_default()),
        created_at: now,
        updated_at: now,
    };
    db.with(|c| insert(c, &memory))?;
    Ok(memory)
}

pub fn get(db: &Db, memory_id: &str) -> rusqlite::Result<Option<BrainMemory>> {
    db.with(|c| c.query_row("SELECT * FROM project_brain WHERE memory_id = ?1", [memory_id], row_to_memory).optional())
}

pub fn list(db: &Db, f: &Filter) -> rusqlite::Result<Vec<BrainMemory>> {
    let mut clauses = vec!["workspace_id = ?".to_string()];
    let mut args: Vec<rusqlite::types::Value> = vec![f.workspace_id.clone().into()];
    for (col, val) in [("project_id", &f.project_id), ("knowledge_type", &f.knowledge_type), ("source_type", &f.source_type), ("status", &f.status)] {
        if let Some(v) = val.as_ref().filter(|v| !v.is_empty()) {
            clauses.push(format!("{col} = ?"));
            args.push(v.clone().into());
        }
    }
    let mut sql = format!("SELECT * FROM project_brain WHERE {} ORDER BY updated_at DESC", clauses.join(" AND "));
    if let Some(limit) = f.limit.filter(|l| *l > 0) {
        sql.push_str(" LIMIT ?");
        args.push(limit.into());
    }
    let mut memories = db.with(|c| {
        let mut stmt = c.prepare(&sql)?;
        let rows = stmt.query_map(rusqlite::params_from_iter(args.iter()), row_to_memory)?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    })?;
    if let Some(q) = f.search.as_deref().map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) {
        memories.retain(|m| {
            m.title.to_lowercase().contains(&q)
                || m.content.to_lowercase().contains(&q)
                || m.reason.as_deref().is_some_and(|r| r.to_lowercase().contains(&q))
                || m.tags.iter().any(|t| t.to_lowercase().contains(&q))
                || m.related_files.iter().any(|t| t.to_lowercase().contains(&q))
        });
    }
    Ok(memories)
}

pub fn update(db: &Db, input: UpdateMemory) -> rusqlite::Result<Option<BrainMemory>> {
    let Some(mut m) = get(db, &input.memory_id)? else { return Ok(None) };
    m.updated_at = now_ms();
    if let Some(t) = input.title {
        m.title = t;
    }
    if let Some(c) = input.content {
        m.content = c;
    }
    if let Some(r) = input.reason {
        m.reason = non_empty(Some(r));
    }
    if let Some(f) = input.related_files {
        m.related_files = f;
    }
    if let Some(t) = input.tags {
        m.tags = t;
    }
    if let Some(extra) = input.metadata {
        let mut merged = m.metadata.as_object().cloned().unwrap_or_default();
        merged.extend(extra);
        m.metadata = Value::Object(merged);
    }
    db.with(|c| {
        c.execute(
            "UPDATE project_brain SET title = ?1, content = ?2, reason = ?3, related_files_json = ?4, tags_json = ?5,
               metadata_json = ?6, updated_at = ?7 WHERE memory_id = ?8",
            params![m.title, m.content, m.reason, json_list(&m.related_files), json_list(&m.tags), m.metadata.to_string(), m.updated_at, m.memory_id],
        )
    })?;
    get(db, &input.memory_id)
}

/// Writes the successor and marks the predecessor `superseded` (TASK-BRAIN-007), atomically.
pub fn supersede(db: &Db, old: &BrainMemory, successor: CreateMemory) -> rusqlite::Result<(BrainMemory, BrainMemory)> {
    let now = now_ms();
    let mut metadata = successor.metadata.unwrap_or_default();
    metadata.insert("supersedes".into(), Value::String(old.memory_id.clone()));
    let project_id = match non_empty(successor.project_id) {
        Some(p) => p,
        None => old.project_id.clone(),
    };
    let new = BrainMemory {
        memory_id: format!("brain-{}", uuid::Uuid::new_v4()),
        project_id,
        workspace_id: successor.workspace_id,
        knowledge_type: successor.knowledge_type,
        title: successor.title,
        content: successor.content,
        reason: non_empty(successor.reason),
        source_type: successor.source_type.unwrap_or_else(|| "human".into()),
        source_id: non_empty(successor.source_id),
        confidence: successor.confidence.unwrap_or(old.confidence),
        status: "active".into(),
        superseded_by: None,
        related_files: successor.related_files.unwrap_or_else(|| old.related_files.clone()),
        tags: successor.tags.unwrap_or_else(|| old.tags.clone()),
        metadata: Value::Object(metadata),
        created_at: now,
        updated_at: now,
    };
    db.tx(|tx| {
        insert(tx, &new)?;
        tx.execute(
            "UPDATE project_brain SET status = 'superseded', superseded_by = ?1, updated_at = ?2 WHERE memory_id = ?3",
            params![new.memory_id, now, old.memory_id],
        )?;
        Ok(())
    })?;
    let updated_old = get(db, &old.memory_id)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?;
    Ok((updated_old, new))
}

pub fn deprecate(db: &Db, memory_id: &str, reason: Option<&str>) -> rusqlite::Result<Option<BrainMemory>> {
    let Some(existing) = get(db, memory_id)? else { return Ok(None) };
    let mut metadata = existing.metadata.as_object().cloned().unwrap_or_default();
    if let Some(r) = reason.filter(|r| !r.is_empty()) {
        metadata.insert("deprecationReason".into(), Value::String(r.into()));
    }
    db.with(|c| {
        c.execute(
            "UPDATE project_brain SET status = 'deprecated', metadata_json = ?1, updated_at = ?2 WHERE memory_id = ?3",
            params![Value::Object(metadata).to_string(), now_ms(), memory_id],
        )
    })?;
    get(db, memory_id)
}
