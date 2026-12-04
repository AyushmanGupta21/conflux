//! Content-addressed verification cache (port of `verification/verificationCache.ts`,
//! TASK-VERIFY-024/025): passed results keyed by workspace + task type + command + target
//! files, invalidated when an associated file changes.

use std::collections::{HashMap, HashSet};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::db::now_ms;

#[derive(Debug, Clone, PartialEq)]
pub struct CacheEntry {
    pub cache_key: String,
    pub task_type: String,
    pub command: String,
    pub exit_code: Option<i64>,
    pub output: String,
    pub status: String,
    pub duration_ms: i64,
    pub timestamp: i64,
}

/// Mirrors `verificationGetCacheStatsResponse`.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub hit_count: u64,
    pub miss_count: u64,
    pub total_entries: u64,
    pub saved_ms: u64,
}

#[derive(Default)]
pub struct VerificationCache {
    entries: HashMap<String, CacheEntry>,
    file_keys: HashMap<String, HashSet<String>>,
    hits: u64,
    misses: u64,
    saved_ms: u64,
}

pub fn key(workspace_id: &str, task_type: &str, command: &str, target_files: &[String], fingerprint: Option<&str>) -> String {
    let mut h = Sha256::new();
    h.update(workspace_id.as_bytes());
    h.update(task_type.as_bytes());
    h.update(command.as_bytes());
    if !target_files.is_empty() {
        let mut sorted = target_files.to_vec();
        sorted.sort();
        h.update(sorted.join(",").as_bytes());
    }
    if let Some(f) = fingerprint {
        h.update(f.as_bytes());
    }
    format!("vcache-{}", &hex::encode(h.finalize())[..24])
}

impl VerificationCache {
    pub fn get(&mut self, key: &str) -> Option<CacheEntry> {
        match self.entries.get(key) {
            Some(e) => {
                self.hits += 1;
                self.saved_ms += e.duration_ms.max(0) as u64;
                Some(e.clone())
            }
            None => {
                self.misses += 1;
                None
            }
        }
    }

    pub fn set(&mut self, mut entry: CacheEntry, associated_files: &[String]) {
        entry.timestamp = now_ms();
        for f in associated_files {
            self.file_keys.entry(f.clone()).or_default().insert(entry.cache_key.clone());
        }
        self.entries.insert(entry.cache_key.clone(), entry);
    }

    /// Drops every entry associated with `file`; returns how many were removed.
    pub fn invalidate_for_file(&mut self, file: &str) -> usize {
        let Some(keys) = self.file_keys.remove(file) else { return 0 };
        keys.iter().filter(|k| self.entries.remove(*k).is_some()).count()
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.file_keys.clear();
    }

    pub fn stats(&self) -> CacheStats {
        CacheStats { hit_count: self.hits, miss_count: self.misses, total_entries: self.entries.len() as u64, saved_ms: self.saved_ms }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_hits_and_invalidation() {
        let k1 = key("w", "test", "npm test", &["b.ts".into(), "a.ts".into()], None);
        let k2 = key("w", "test", "npm test", &["a.ts".into(), "b.ts".into()], None);
        assert_eq!(k1, k2);
        assert!(k1.starts_with("vcache-") && k1.len() == 31);
        assert_ne!(k1, key("w", "lint", "npm test", &[], None));

        let mut c = VerificationCache::default();
        assert!(c.get(&k1).is_none());
        let entry = CacheEntry {
            cache_key: k1.clone(),
            task_type: "test".into(),
            command: "npm test".into(),
            exit_code: Some(0),
            output: "ok".into(),
            status: "passed".into(),
            duration_ms: 120,
            timestamp: 0,
        };
        c.set(entry, &["src/a.ts".into()]);
        assert_eq!(c.get(&k1).unwrap().output, "ok");
        assert_eq!(c.stats(), CacheStats { hit_count: 1, miss_count: 1, total_entries: 1, saved_ms: 120 });
        assert_eq!(c.invalidate_for_file("src/other.ts"), 0);
        assert_eq!(c.invalidate_for_file("src/a.ts"), 1);
        assert_eq!(c.stats().total_entries, 0);
    }
}
