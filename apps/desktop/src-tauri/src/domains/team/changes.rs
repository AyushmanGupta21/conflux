//! Files a command or MCP tool changed in the workspace (docs/plans/multi-device-agents.md,
//! slice 4). `write_file` is claimed before it writes; `run_command` and MCP tools can change
//! any file, so for team runs the runtime snapshots the workspace before the call and diffs it
//! after, then claims what changed. This is **detection, not prevention**: the change already
//! happened when it is found.
//!
//! The snapshot is metadata only (size + modification time per file), never contents. It
//! follows the search index's rules: `.gitignore`/`.confluxignore` are respected, version
//! control and build/dependency folders are skipped, links are not followed. A workspace with
//! more than [`MAX_FILES`] files is not snapshotted (`None`), and nothing is reported for it.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use ignore::WalkBuilder;

use crate::domains::search::generated;
use crate::fs::pathsafe;

/// Larger workspaces are not checked (two walks per command would be too slow).
pub const MAX_FILES: usize = 20_000;
/// Most changed paths claimed and reported per call; the rest are counted.
pub const MAX_REPORTED: usize = 50;

const SKIPPED_DIRS: [&str; 4] = [".git", ".vscode", ".idea", ".conflux"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Stamp {
    len: u64,
    modified_ns: u128,
}

/// Size and modification time of every (non-ignored) file under the workspace root.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Snapshot {
    files: BTreeMap<String, Stamp>,
}

/// What changed between two snapshots: project-relative paths, sorted.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Changes {
    /// Created, modified or deleted files, at most [`MAX_REPORTED`].
    pub paths: Vec<String>,
    /// Changed files beyond [`MAX_REPORTED`].
    pub more: usize,
}

impl Snapshot {
    /// Walks `root`; `None` when it cannot be read or has more than [`MAX_FILES`] files.
    pub fn take(root: &Path) -> Option<Self> {
        let mut builder = WalkBuilder::new(root);
        builder
            .hidden(false)
            .parents(false)
            .ignore(true)
            .git_ignore(true)
            .git_global(false)
            .git_exclude(true)
            .require_git(false)
            .follow_links(false)
            .add_custom_ignore_filename(".confluxignore");
        builder.filter_entry(|entry| {
            if !entry.file_type().is_some_and(|t| t.is_dir()) {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            !(SKIPPED_DIRS.contains(&name.as_ref()) || generated::is_artifact_dir(&name))
        });
        let mut files = BTreeMap::new();
        for entry in builder.build() {
            let Ok(entry) = entry else { continue };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                continue;
            }
            let Some(rel) = pathsafe::to_relative(root, entry.path()).filter(|r| !r.is_empty()) else { continue };
            let Ok(meta) = entry.metadata() else { continue };
            let modified_ns = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
            files.insert(rel, Stamp { len: meta.len(), modified_ns });
            if files.len() > MAX_FILES {
                return None;
            }
        }
        Some(Self { files })
    }

    /// [`Self::take`] off the async runtime.
    pub async fn take_async(root: PathBuf) -> Option<Self> {
        tokio::task::spawn_blocking(move || Self::take(&root)).await.ok().flatten()
    }

    pub fn len(&self) -> usize {
        self.files.len()
    }

    /// The file existed when the snapshot was taken.
    pub fn contains(&self, rel: &str) -> bool {
        self.files.contains_key(rel)
    }

    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    /// Files created, modified (size or time) or deleted since `self`.
    pub fn changes_to(&self, after: &Snapshot) -> Changes {
        let mut all: Vec<&String> = Vec::new();
        for (path, stamp) in &after.files {
            if self.files.get(path) != Some(stamp) {
                all.push(path);
            }
        }
        for path in self.files.keys() {
            if !after.files.contains_key(path) {
                all.push(path);
            }
        }
        all.sort();
        all.dedup();
        let more = all.len().saturating_sub(MAX_REPORTED);
        Changes { paths: all.into_iter().take(MAX_REPORTED).cloned().collect(), more }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("conflux-changes-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn finds_created_modified_and_deleted_files_and_skips_ignored_ones() {
        let root = temp_root();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/x")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join("src/a.ts"), "a").unwrap();
        std::fs::write(root.join("src/gone.ts"), "g").unwrap();
        std::fs::write(root.join("src/same.ts"), "s").unwrap();
        std::fs::write(root.join(".gitignore"), "*.log\n").unwrap();
        let before = Snapshot::take(&root).unwrap();
        assert_eq!(before.len(), 4);

        std::fs::write(root.join("src/a.ts"), "a, longer").unwrap();
        std::fs::remove_file(root.join("src/gone.ts")).unwrap();
        std::fs::write(root.join("new.ts"), "n").unwrap();
        std::fs::write(root.join("debug.log"), "ignored by .gitignore").unwrap();
        std::fs::write(root.join("node_modules/x/index.js"), "dependency").unwrap();
        std::fs::write(root.join(".git/index"), "vcs").unwrap();
        let after = Snapshot::take(&root).unwrap();
        let changes = before.changes_to(&after);
        assert_eq!(changes.paths, vec!["new.ts", "src/a.ts", "src/gone.ts"]);
        assert_eq!(changes.more, 0);
        assert_eq!(after.changes_to(&after), Changes::default());
    }

    #[test]
    fn caps_the_report() {
        let root = temp_root();
        let before = Snapshot::take(&root).unwrap();
        assert!(before.is_empty());
        for i in 0..(MAX_REPORTED + 3) {
            std::fs::write(root.join(format!("f{i:03}.txt")), "x").unwrap();
        }
        let changes = before.changes_to(&Snapshot::take(&root).unwrap());
        assert_eq!((changes.paths.len(), changes.more), (MAX_REPORTED, 3));
    }
}
