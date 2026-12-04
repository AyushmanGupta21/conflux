//! `workspace:getMemoryLimits` / `workspace:configureMemoryLimits` (port of the workspace
//! handler entries and `resource/memoryLimitManager.ts`).
//!
//! The Electron manager bounded LRU caches and watched the V8 heap. In the Rust core the
//! bounded structure that matters is the search index: `maxSearchIndexNodes` caps it, its
//! size is `searchIndexNodesCount`, and memory pressure (the core process's resident memory
//! reaching 85 % of `maxHeapLimitMb`) trims its symbol table. There is no separate file or
//! commit cache in the Rust core, so those counts are 0; their limits are kept for the
//! contract.

use std::sync::Arc;

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System};
use tauri::{AppHandle, Manager};

use super::search::{self, index::SearchIndex};
use crate::error::{IpcError, IpcResult};
use crate::ipc::{Ctx, Registry};

const PRESSURE_RATIO: f64 = 0.85;
const PRESSURE_TRIM_RATIO: f64 = 0.3;

/// Mirrors `memoryLimitConfigSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryLimitConfig {
    pub max_cached_files: u64,
    pub max_cached_commits: u64,
    pub max_search_index_nodes: u64,
    pub max_heap_limit_mb: f64,
}

impl Default for MemoryLimitConfig {
    fn default() -> Self {
        Self { max_cached_files: 1000, max_cached_commits: 500, max_search_index_nodes: 50_000, max_heap_limit_mb: 512.0 }
    }
}

/// Mirrors `memoryLimitStatusSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MemoryLimitStatus {
    pub config: MemoryLimitConfig,
    pub current_heap_usage_mb: f64,
    pub cached_files_count: u64,
    pub cached_commits_count: u64,
    pub search_index_nodes_count: u64,
    pub is_pressure_active: bool,
}

/// `workspaceConfigureMemoryLimitsRequest`: every field optional.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureRequest {
    max_cached_files: Option<f64>,
    max_cached_commits: Option<f64>,
    max_search_index_nodes: Option<f64>,
    max_heap_limit_mb: Option<f64>,
}

fn positive_int(field: &str, value: Option<f64>) -> IpcResult<Option<u64>> {
    match value {
        None => Ok(None),
        Some(v) if v.is_finite() && v.fract() == 0.0 && v > 0.0 && v <= u64::MAX as f64 => Ok(Some(v as u64)),
        Some(_) => Err(IpcError::invalid(format!("{field} must be a positive integer."))),
    }
}

impl ConfigureRequest {
    /// The validated config after applying this request to `current`.
    pub fn apply(&self, current: &MemoryLimitConfig) -> IpcResult<MemoryLimitConfig> {
        let mut next = current.clone();
        if let Some(v) = positive_int("maxCachedFiles", self.max_cached_files)? {
            next.max_cached_files = v;
        }
        if let Some(v) = positive_int("maxCachedCommits", self.max_cached_commits)? {
            next.max_cached_commits = v;
        }
        if let Some(v) = positive_int("maxSearchIndexNodes", self.max_search_index_nodes)? {
            next.max_search_index_nodes = v;
        }
        if let Some(v) = self.max_heap_limit_mb {
            if !(v.is_finite() && v > 0.0) {
                return Err(IpcError::invalid("maxHeapLimitMb must be a positive number."));
            }
            next.max_heap_limit_mb = v;
        }
        Ok(next)
    }
}

#[derive(Default)]
pub struct MemoryLimits {
    config: RwLock<MemoryLimitConfig>,
}

/// Resident memory of this process in MB (two decimals, like the TS heap figure).
fn current_usage_mb() -> f64 {
    let Ok(pid) = sysinfo::get_current_pid() else { return 0.0 };
    let Ok(mut sys) = System::new() else { return 0.0 };
    sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), false, ProcessRefreshKind::nothing().with_memory());
    let bytes = sys.process(pid).map(|p| p.memory()).unwrap_or(0);
    (bytes as f64 / (1024.0 * 1024.0) * 100.0).round() / 100.0
}

impl MemoryLimits {
    pub fn config(&self) -> MemoryLimitConfig {
        self.config.read().clone()
    }

    /// Current status; under pressure the search index's symbol table is trimmed first.
    pub fn status_with(&self, index: &SearchIndex, usage_mb: f64) -> MemoryLimitStatus {
        let config = self.config();
        let is_pressure_active = usage_mb >= config.max_heap_limit_mb * PRESSURE_RATIO;
        if is_pressure_active {
            let trimmed = index.trim_symbols(PRESSURE_TRIM_RATIO);
            log::info!("memory pressure ({usage_mb} MB): trimmed symbols of {trimmed} files");
        }
        MemoryLimitStatus {
            config,
            current_heap_usage_mb: usage_mb,
            cached_files_count: 0,
            cached_commits_count: 0,
            search_index_nodes_count: index.indexed_count() as u64,
            is_pressure_active,
        }
    }

    pub fn configure(&self, req: &ConfigureRequest, index: &SearchIndex) -> IpcResult<()> {
        let next = req.apply(&self.config())?;
        index.set_max_nodes(usize::try_from(next.max_search_index_nodes).unwrap_or(usize::MAX));
        *self.config.write() = next;
        Ok(())
    }
}

#[derive(Debug, Default, Deserialize)]
struct GetRequest {}

#[derive(Serialize)]
struct StatusResponse {
    status: MemoryLimitStatus,
}

fn limits(ctx: &Ctx) -> Arc<MemoryLimits> {
    ctx.app.state::<Arc<MemoryLimits>>().inner().clone()
}

pub fn init(app: &AppHandle) {
    app.manage(Arc::new(MemoryLimits::default()));
}

pub fn register(r: &mut Registry) {
    r.add("workspace:getMemoryLimits", |ctx: Ctx, _: GetRequest| async move {
        let status = limits(&ctx).status_with(&search::index(&ctx.app), current_usage_mb());
        Ok::<_, IpcError>(StatusResponse { status })
    });

    r.add("workspace:configureMemoryLimits", |ctx: Ctx, req: ConfigureRequest| async move {
        let (limits, index) = (limits(&ctx), search::index(&ctx.app));
        limits.configure(&req, &index)?;
        Ok(StatusResponse { status: limits.status_with(&index, current_usage_mb()) })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn configure(json: serde_json::Value) -> ConfigureRequest {
        serde_json::from_value(json).unwrap()
    }

    #[test]
    fn configure_validates_and_applies_partial_updates() {
        let (limits, index) = (MemoryLimits::default(), SearchIndex::new());
        limits.configure(&configure(serde_json::json!({ "maxSearchIndexNodes": 10, "maxHeapLimitMb": 256.5 })), &index).unwrap();
        let config = limits.config();
        assert_eq!((config.max_search_index_nodes, config.max_heap_limit_mb, config.max_cached_files), (10, 256.5, 1000));
        assert_eq!(index.cap(), 10, "the search index honours maxSearchIndexNodes");

        for bad in [
            serde_json::json!({ "maxCachedFiles": 0 }),
            serde_json::json!({ "maxCachedCommits": 1.5 }),
            serde_json::json!({ "maxSearchIndexNodes": -3 }),
            serde_json::json!({ "maxHeapLimitMb": 0 }),
        ] {
            assert_eq!(limits.configure(&configure(bad.clone()), &index).unwrap_err().code, "INVALID_PAYLOAD", "{bad}");
        }
        assert_eq!(limits.config().max_search_index_nodes, 10, "a rejected update changes nothing");
    }

    #[test]
    fn status_matches_the_contract_and_reports_pressure() {
        let (limits, index) = (MemoryLimits::default(), SearchIndex::new());
        let status = limits.status_with(&index, 100.0);
        assert!(!status.is_pressure_active);
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["config"]["maxSearchIndexNodes"], 50_000);
        assert_eq!(json["searchIndexNodesCount"], 0);
        assert!(json.get("currentHeapUsageMb").is_some_and(|v| v.is_number()));
        assert!(limits.status_with(&index, 500.0).is_pressure_active);
        assert!(current_usage_mb() > 0.0);
    }
}
