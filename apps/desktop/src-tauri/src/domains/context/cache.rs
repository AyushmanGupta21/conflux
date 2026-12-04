//! Context cache with targeted invalidation (port of `context/contextCache.ts`,
//! TASK-CONTEXT-028/029/030). Keys are `workspace:source:subKey`; entries expire after a TTL.

use std::collections::HashMap;

use super::ContextItem;
use crate::db::now_ms;

pub const DEFAULT_TTL_MS: i64 = 5 * 60 * 1000;

struct Entry {
    items: Vec<ContextItem>,
    expires_at: i64,
}

/// Project events that invalidate cached context.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ProjectEvent<'a> {
    FileChanged(Option<&'a str>),
    GitCommitted,
    BranchSwitched,
    VerificationFinished,
    PolicyUpdated,
}

pub struct ContextCache {
    entries: HashMap<String, Entry>,
    ttl_ms: i64,
}

impl Default for ContextCache {
    fn default() -> Self {
        Self::new(DEFAULT_TTL_MS)
    }
}

fn key(workspace_id: &str, source_id: &str, sub_key: &str) -> String {
    format!("{workspace_id}:{source_id}:{sub_key}")
}

impl ContextCache {
    pub fn new(ttl_ms: i64) -> Self {
        Self { entries: HashMap::new(), ttl_ms }
    }

    pub fn get(&mut self, workspace_id: &str, source_id: &str, sub_key: &str) -> Option<Vec<ContextItem>> {
        let k = key(workspace_id, source_id, sub_key);
        match self.entries.get(&k) {
            Some(e) if now_ms() <= e.expires_at => Some(e.items.clone()),
            Some(_) => {
                self.entries.remove(&k);
                None
            }
            None => None,
        }
    }

    pub fn set(&mut self, workspace_id: &str, source_id: &str, sub_key: &str, items: Vec<ContextItem>, ttl_ms: Option<i64>) {
        let expires_at = now_ms() + ttl_ms.unwrap_or(self.ttl_ms);
        self.entries.insert(key(workspace_id, source_id, sub_key), Entry { items, expires_at });
    }

    /// Drops a workspace's entries, optionally only one source's.
    pub fn invalidate(&mut self, workspace_id: &str, source_id: Option<&str>) -> usize {
        let prefix = match source_id {
            Some(s) => format!("{workspace_id}:{s}:"),
            None => format!("{workspace_id}:"),
        };
        let before = self.entries.len();
        self.entries.retain(|k, _| !k.starts_with(&prefix));
        before - self.entries.len()
    }

    /// Drops cached file items that contain `relative_path`.
    pub fn invalidate_path(&mut self, workspace_id: &str, relative_path: &str) -> usize {
        let prefix = format!("{workspace_id}:files-source:");
        let before = self.entries.len();
        self.entries.retain(|k, e| {
            !(k.starts_with(&prefix)
                && e.items.iter().any(|i| {
                    i.provenance.uri.as_deref() == Some(relative_path)
                        || i.metadata.get("relativePath").and_then(|v| v.as_str()) == Some(relative_path)
                }))
        });
        before - self.entries.len()
    }

    pub fn handle_event(&mut self, workspace_id: &str, event: ProjectEvent<'_>) -> usize {
        match event {
            ProjectEvent::FileChanged(Some(path)) => self.invalidate_path(workspace_id, path),
            ProjectEvent::FileChanged(None) => self.invalidate(workspace_id, Some("files-source")),
            ProjectEvent::GitCommitted | ProjectEvent::BranchSwitched => self.invalidate(workspace_id, Some("git-source")),
            ProjectEvent::VerificationFinished => self.invalidate(workspace_id, Some("verification-source")),
            ProjectEvent::PolicyUpdated => self.invalidate(workspace_id, None),
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::context::{build_item, TrustLevel};

    #[test]
    fn caches_expires_and_invalidates() {
        let mut c = ContextCache::default();
        let file = build_item("f", "File", "x", "files-source", "files", TrustLevel::Internal, Some("src/a.ts"), 0.5);
        c.set("w", "files-source", "tabs", vec![file], None);
        c.set("w", "git-source", "default", vec![], None);
        c.set("other", "git-source", "default", vec![], None);
        assert_eq!(c.get("w", "files-source", "tabs").unwrap().len(), 1);
        assert_eq!(c.handle_event("w", ProjectEvent::FileChanged(Some("src/b.ts"))), 0);
        assert_eq!(c.handle_event("w", ProjectEvent::FileChanged(Some("src/a.ts"))), 1);
        assert!(c.get("w", "files-source", "tabs").is_none());
        assert_eq!(c.handle_event("w", ProjectEvent::BranchSwitched), 1);
        assert_eq!(c.handle_event("other", ProjectEvent::PolicyUpdated), 1);
        c.set("w", "git-source", "default", vec![], Some(-1));
        assert!(c.get("w", "git-source", "default").is_none());
    }
}
