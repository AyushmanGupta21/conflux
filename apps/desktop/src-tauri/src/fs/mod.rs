//! Workspace filesystem operations (port of `workspace/filesystemService.ts`).

pub mod mutate;
pub mod pathsafe;
pub mod watcher;

use std::path::Path;
use std::time::UNIX_EPOCH;

use serde::Serialize;

use crate::error::{IpcError, IpcResult};
use pathsafe::resolve_within;

pub const MAX_TEXT_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// Hidden from the explorer like VS Code's default `files.exclude`.
pub const EXPLORER_HIDDEN: [&str; 6] = [".git", ".svn", ".hg", "CVS", ".DS_Store", "Thumbs.db"];

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub is_directory: bool,
    pub is_file: bool,
    pub is_symlink: bool,
}

/// Modification time in milliseconds (fractional, like Node's `mtimeMs`).
pub fn mtime_ms(path: &Path) -> Option<f64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).ok()?.as_secs_f64() * 1000.0)
}

pub fn list_directory(root: &Path, relative: &str) -> IpcResult<Vec<DirEntry>> {
    let target = resolve_within(root, relative)?;
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&target)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if EXPLORER_HIDDEN.contains(&name.as_str()) {
            continue;
        }
        let ft = entry.file_type()?;
        // Like Node's Dirent, a symlink reports the link itself, not its target.
        entries.push(DirEntry { name, is_directory: ft.is_dir(), is_file: ft.is_file(), is_symlink: ft.is_symlink() });
    }
    entries.sort_by(|a, b| b.is_directory.cmp(&a.is_directory).then_with(|| natural_cmp(&a.name, &b.name)));
    Ok(entries)
}

/// Case-insensitive ordering like `localeCompare` in the explorer.
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadResult {
    pub content: String,
    pub modified_at: f64,
}

pub fn read_text_file(root: &Path, relative: &str) -> IpcResult<ReadResult> {
    let target = resolve_within(root, relative)?;
    let meta = std::fs::metadata(&target)?;
    if meta.is_dir() {
        return Err(IpcError::invalid("That path is a folder, not a file."));
    }
    if meta.len() > MAX_TEXT_FILE_BYTES {
        return Err(IpcError::invalid(format!(
            "File is {} bytes, which exceeds the {MAX_TEXT_FILE_BYTES}-byte read limit.",
            meta.len()
        )));
    }
    let bytes = std::fs::read(&target)?;
    let content = String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned());
    Ok(ReadResult { content, modified_at: mtime_ms(&target).unwrap_or(0.0) })
}

/// Writes atomically (temp file + rename) and refuses to overwrite a file that changed on
/// disk since the editor read it (`expected_modified_at`).
pub fn write_text_file(root: &Path, relative: &str, content: &str, expected_modified_at: Option<f64>) -> IpcResult<f64> {
    if content.len() as u64 > MAX_TEXT_FILE_BYTES {
        return Err(IpcError::invalid(format!(
            "File is {} bytes, which exceeds the {MAX_TEXT_FILE_BYTES}-byte write limit.",
            content.len()
        )));
    }
    let target = resolve_within(root, relative)?;
    if let Some(expected) = expected_modified_at {
        match mtime_ms(&target) {
            None => return Err(IpcError::conflict("This file was deleted on disk since it was opened.")),
            // Sub-millisecond tolerance: values round-trip through JSON as f64.
            Some(current) if (current - expected).abs() > 0.5 => {
                return Err(IpcError::conflict("This file was changed on disk since it was opened."));
            }
            _ => {}
        }
    }
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = target.with_file_name(format!(
        ".{}.conflux-tmp-{}",
        target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
        std::process::id()
    ));
    std::fs::write(&tmp, content.as_bytes())?;
    if let Err(e) = std::fs::rename(&tmp, &target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.into());
    }
    Ok(mtime_ms(&target).unwrap_or_else(|| crate::db::now_ms() as f64))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_read_write_roundtrip_with_conflict_detection() {
        let root = std::env::temp_dir().join(format!("conflux-fs-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("b.txt"), "b").unwrap();
        std::fs::write(root.join("A.txt"), "a").unwrap();

        let names: Vec<_> = list_directory(&root, "").unwrap().into_iter().map(|e| e.name).collect();
        assert_eq!(names, ["src", "A.txt", "b.txt"]);

        let read = read_text_file(&root, "A.txt").unwrap();
        assert_eq!(read.content, "a");
        let m2 = write_text_file(&root, "A.txt", "a2", Some(read.modified_at)).unwrap();
        assert_eq!(read_text_file(&root, "A.txt").unwrap().content, "a2");
        // Stale expected time: conflict.
        let err = write_text_file(&root, "A.txt", "a3", Some(m2 - 10_000.0)).unwrap_err();
        assert_eq!(err.code, "CONFLICT");
        // New nested file without expectation.
        write_text_file(&root, "src/new/x.ts", "x", None).unwrap();
        assert_eq!(read_text_file(&root, "src/new/x.ts").unwrap().content, "x");
        assert!(read_text_file(&root, "../escape").is_err());
        let _ = std::fs::remove_dir_all(root);
    }
}
