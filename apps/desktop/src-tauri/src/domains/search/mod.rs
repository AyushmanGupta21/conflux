//! `search:*` channels (port of `ipc/handlers/search.ts`, `search/searchIndex.ts`,
//! `search/symbolExtractor.ts`, `workspace/generatedFileFilter.ts`).
//!
//! The index follows the open workspace: it is rebuilt when a workspace opens
//! (`core.workspace_opened`, last-active editor file first) and kept fresh from the watcher
//! (`core.file_changes`). If the change stream overflows, the workspace is re-crawled.

pub mod generated;
pub mod index;
pub mod symbols;

use std::sync::Arc;

use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use tokio::sync::broadcast::error::RecvError;

use self::index::{IndexingStatus, QueryType, SearchIndex, SearchMatch};
use super::workspace::require_active;
use crate::db::Db;
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};
use crate::state::Core;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryRequest {
    workspace_id: String,
    query: String,
    #[serde(rename = "type")]
    kind: Option<String>,
    max_results: Option<f64>,
}

#[derive(Serialize)]
struct QueryResponse {
    matches: Vec<SearchMatch>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct StatusRequest {
    #[allow(dead_code)] // accepted for contract parity; the index serves the open workspace
    workspace_id: Option<String>,
}

#[derive(Serialize)]
struct StatusResponse {
    status: IndexingStatus,
}

pub fn index(app: &AppHandle) -> Arc<SearchIndex> {
    app.state::<Arc<SearchIndex>>().inner().clone()
}

/// The last-active editor file of `workspace_id` (indexed before the full crawl).
fn last_active_file(db: &Db, workspace_id: &str) -> Option<String> {
    let json: Option<String> = db
        .with(|c| {
            c.query_row("SELECT state_json FROM workspace_editor_state WHERE workspace_id = ?1", [workspace_id], |r| r.get(0))
                .optional()
        })
        .ok()
        .flatten();
    let value: serde_json::Value = serde_json::from_str(&json?).ok()?;
    value.get("activeRelativePath")?.as_str().map(str::to_string)
}

fn validate_query(req: &QueryRequest) -> IpcResult<(QueryType, usize)> {
    if req.workspace_id.is_empty() {
        return Err(IpcError::invalid("workspaceId must not be empty."));
    }
    if req.query.is_empty() {
        return Err(IpcError::invalid("query must not be empty."));
    }
    let kind = match req.kind.as_deref() {
        None => QueryType::All,
        Some(k) => QueryType::parse(k).ok_or_else(|| IpcError::invalid("type must be one of: all, path, content, symbol."))?,
    };
    let max = match req.max_results {
        None => 50,
        Some(n) if n.fract() == 0.0 && (1.0..=500.0).contains(&n) => n as usize,
        Some(_) => return Err(IpcError::invalid("maxResults must be an integer between 1 and 500.")),
    };
    Ok((kind, max))
}

pub fn register(r: &mut Registry) {
    r.add("search:query", |ctx: Ctx, req: QueryRequest| async move {
        let (kind, max_results) = validate_query(&req)?;
        require_active(&ctx, &req.workspace_id)?;
        let idx = index(&ctx.app);
        let matches = tauri::async_runtime::spawn_blocking(move || idx.query(&req.workspace_id, &req.query, kind, max_results))
            .await
            .map_err(|e| IpcError::internal(format!("search failed: {e}")))?;
        Ok(QueryResponse { matches })
    });

    r.add("search:getIndexingStatus", |ctx: Ctx, _: StatusRequest| async move {
        Ok::<_, IpcError>(StatusResponse { status: index(&ctx.app).status() })
    });
}

/// Starts (or restarts) indexing of the open workspace in the background.
fn reindex_active(core: &Arc<Core>, idx: &Arc<SearchIndex>) {
    let Some(ws) = core.workspace.active() else {
        idx.clear();
        return;
    };
    // `begin` runs here, in event order, so an older crawl can never win a race.
    let generation = idx.begin(&ws.workspace_id, &ws.root());
    let priority = last_active_file(&core.db, &ws.workspace_id);
    let idx = idx.clone();
    tauri::async_runtime::spawn_blocking(move || idx.crawl(generation, priority.as_deref()));
}

pub fn init(app: &AppHandle) {
    let idx = Arc::new(SearchIndex::new());
    app.manage(idx.clone());
    let core = app.state::<Arc<Core>>().inner().clone();

    let mut opened = core.workspace_opened.subscribe();
    let (open_core, open_idx) = (core.clone(), idx.clone());
    tauri::async_runtime::spawn(async move {
        loop {
            match opened.recv().await {
                Ok(_) | Err(RecvError::Lagged(_)) => reindex_active(&open_core, &open_idx),
                Err(RecvError::Closed) => break,
            }
        }
    });

    let mut changes = core.file_changes.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            match changes.recv().await {
                Ok(change) => {
                    let idx = idx.clone();
                    let _ = tauri::async_runtime::spawn_blocking(move || idx.handle_file_changed(&change)).await;
                }
                // Too many changes at once (checkout, generator): rebuild instead of guessing.
                Err(RecvError::Lagged(_)) => reindex_active(&core, &idx),
                Err(RecvError::Closed) => break,
            }
        }
    });
}

/// Stops any crawl in progress (app exit).
pub fn shutdown(app: &AppHandle) {
    if let Some(idx) = app.try_state::<Arc<SearchIndex>>() {
        idx.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn req(json: serde_json::Value) -> QueryRequest {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn query_validation_matches_the_contract() {
        let (kind, max) = validate_query(&req(serde_json::json!({ "workspaceId": "w", "query": "x" }))).unwrap();
        assert_eq!((kind, max), (QueryType::All, 50));
        let (kind, max) =
            validate_query(&req(serde_json::json!({ "workspaceId": "w", "query": "x", "type": "symbol", "maxResults": 500 }))).unwrap();
        assert_eq!((kind, max), (QueryType::Symbol, 500));
        for bad in [
            serde_json::json!({ "workspaceId": "w", "query": "" }),
            serde_json::json!({ "workspaceId": "", "query": "x" }),
            serde_json::json!({ "workspaceId": "w", "query": "x", "type": "regex" }),
            serde_json::json!({ "workspaceId": "w", "query": "x", "maxResults": 0 }),
            serde_json::json!({ "workspaceId": "w", "query": "x", "maxResults": 501 }),
            serde_json::json!({ "workspaceId": "w", "query": "x", "maxResults": 1.5 }),
        ] {
            assert_eq!(validate_query(&req(bad.clone())).unwrap_err().code, "INVALID_PAYLOAD", "{bad}");
        }
    }

    #[test]
    fn reads_the_last_active_file_from_editor_state() {
        let db = Db::memory().unwrap();
        db.with(|c| {
            c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('p', 'local', 'P', 0)", [])?;
            c.execute(
                "INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, created_at, last_opened_at)
                 VALUES ('w', 'p', 'C:\\p', 'p', 0, 0)",
                [],
            )?;
            c.execute(
                "INSERT INTO workspace_editor_state (workspace_id, state_json, updated_at) VALUES ('w', ?1, 0)",
                [r#"{"openTabs":[],"activeRelativePath":"src/main.ts","activeCursor":null,"activeSelection":null}"#],
            )
        })
        .unwrap();
        assert_eq!(last_active_file(&db, "w").as_deref(), Some("src/main.ts"));
        assert_eq!(last_active_file(&db, "missing"), None);
    }
}
