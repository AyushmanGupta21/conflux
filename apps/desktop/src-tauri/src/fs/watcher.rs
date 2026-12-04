//! Workspace file watcher (port of `workspace/workspaceWatcher.ts`, chokidar → notify).
//! Emits normalised `created | modified | deleted` events with workspace-relative paths,
//! skipping `node_modules` and `.git`.

use std::path::{Path, PathBuf};

use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;

use super::pathsafe::to_relative;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub kind: &'static str,
    pub relative_path: String,
    pub is_directory: bool,
}

pub struct WorkspaceWatcher {
    _inner: RecommendedWatcher,
}

fn ignored(rel: &str) -> bool {
    rel.split('/').any(|s| s == "node_modules" || s == ".git")
}

impl WorkspaceWatcher {
    pub fn start(root: &Path, on_change: impl Fn(FileChange) + Send + 'static) -> notify::Result<Self> {
        let root: PathBuf = root.to_path_buf();
        let cb_root = root.clone();
        let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
            let Ok(event) = res else { return };
            for (kind, path) in classify(&event) {
                let Some(rel) = to_relative(&cb_root, &path) else { continue };
                if rel.is_empty() || ignored(&rel) {
                    continue;
                }
                // Removed paths can't be stat'ed; infer from the event kind.
                let is_directory = match event.kind {
                    EventKind::Create(CreateKind::Folder) | EventKind::Remove(RemoveKind::Folder) => true,
                    _ => path.is_dir(),
                };
                on_change(FileChange { kind, relative_path: rel, is_directory });
            }
        })?;
        watcher.watch(&root, RecursiveMode::Recursive)?;
        Ok(Self { _inner: watcher })
    }
}

fn classify(event: &notify::Event) -> Vec<(&'static str, PathBuf)> {
    match &event.kind {
        EventKind::Create(_) => event.paths.iter().map(|p| ("created", p.clone())).collect(),
        EventKind::Remove(_) => event.paths.iter().map(|p| ("deleted", p.clone())).collect(),
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) => event.paths.iter().map(|p| ("deleted", p.clone())).collect(),
        EventKind::Modify(ModifyKind::Name(RenameMode::To)) => event.paths.iter().map(|p| ("created", p.clone())).collect(),
        EventKind::Modify(ModifyKind::Name(RenameMode::Both)) if event.paths.len() == 2 => {
            vec![("deleted", event.paths[0].clone()), ("created", event.paths[1].clone())]
        }
        EventKind::Modify(ModifyKind::Name(_)) => event
            .paths
            .iter()
            .map(|p| (if p.exists() { "created" } else { "deleted" }, p.clone()))
            .collect(),
        EventKind::Modify(_) => event.paths.iter().filter(|p| p.is_file()).map(|p| ("modified", p.clone())).collect(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    #[test]
    fn reports_relative_changes_and_skips_ignored_dirs() {
        let root = crate::fs::pathsafe::canonical(&{
            let d = std::env::temp_dir().join(format!("conflux-w-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(d.join("node_modules")).unwrap();
            d
        })
        .unwrap();
        let (tx, rx) = mpsc::channel();
        let _w = WorkspaceWatcher::start(&root, move |c| {
            let _ = tx.send(c);
        })
        .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        std::fs::write(root.join("node_modules/skip.js"), "x").unwrap();
        std::fs::write(root.join("hello.txt"), "x").unwrap();
        let mut seen = Vec::new();
        while let Ok(c) = rx.recv_timeout(Duration::from_secs(3)) {
            seen.push(c);
            if seen.iter().any(|c: &FileChange| c.relative_path == "hello.txt") {
                break;
            }
        }
        assert!(seen.iter().any(|c| c.relative_path == "hello.txt" && c.kind == "created"));
        assert!(seen.iter().all(|c| !c.relative_path.starts_with("node_modules")));
    }
}
