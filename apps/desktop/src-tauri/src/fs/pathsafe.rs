//! Workspace boundary enforcement (port of `workspace/pathSafety.ts`).
//!
//! Every renderer-supplied path is relative to the open workspace. It is rejected if it is
//! absolute/UNC, contains NUL or a Windows Alternate Data Stream (`:`), uses a reserved device
//! name, or — after resolving symlinks on the deepest existing ancestor — lands outside the
//! workspace root or on another drive.

use std::path::{Component, Path, PathBuf};

use crate::error::IpcError;

#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct BoundaryError(pub &'static str);

impl From<BoundaryError> for IpcError {
    fn from(e: BoundaryError) -> Self {
        IpcError::unauthorized(e.0)
    }
}

const RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2",
    "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

pub(crate) fn is_reserved(segment: &str) -> bool {
    let base = segment.split('.').next().unwrap_or("").to_ascii_uppercase();
    RESERVED.contains(&base.as_str())
}

/// Canonical form without the `\\?\` prefix (keeps paths readable and comparable).
pub fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    dunce::canonicalize(path)
}

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Resolves `relative` inside `root`, following symlinks, and refuses anything that escapes.
pub fn resolve_within(root: &Path, relative: &str) -> Result<PathBuf, BoundaryError> {
    if relative.contains('\0') {
        return Err(BoundaryError("Path contains prohibited null bytes."));
    }
    if cfg!(windows) && relative.contains(':') {
        return Err(BoundaryError("Path contains prohibited Alternate Data Stream syntax."));
    }
    if relative.starts_with("\\\\") || relative.starts_with("//") || Path::new(relative).is_absolute() || relative.starts_with('/') || relative.starts_with('\\') {
        return Err(BoundaryError("Absolute or UNC paths are not allowed; provide a path relative to the workspace root."));
    }
    if relative.split(['/', '\\']).any(is_reserved) {
        return Err(BoundaryError("Path contains a reserved name."));
    }

    let real_root = canonical(root).map_err(|_| BoundaryError("The workspace folder is not accessible."))?;
    let candidate = lexical_normalize(&real_root.join(relative));

    // Resolve symlinks on the deepest ancestor that exists; the rest is appended as-is.
    let mut existing = candidate.clone();
    let mut remainder = Vec::new();
    while !existing.exists() {
        match (existing.file_name().map(|n| n.to_os_string()), existing.parent()) {
            (Some(name), Some(parent)) => {
                remainder.push(name);
                existing = parent.to_path_buf();
            }
            _ => break,
        }
    }
    let mut effective = canonical(&existing).unwrap_or(existing);
    for part in remainder.into_iter().rev() {
        effective.push(part);
    }

    let inside = if cfg!(windows) {
        let r = real_root.to_string_lossy().to_lowercase();
        let e = effective.to_string_lossy().to_lowercase();
        e == r || e.starts_with(&format!("{}\\", r.trim_end_matches('\\')))
    } else {
        effective.starts_with(&real_root)
    };
    if !inside {
        return Err(BoundaryError("Resolved path escapes the workspace root."));
    }
    Ok(effective)
}

/// Workspace-relative display form with forward slashes.
pub fn to_relative(root: &Path, absolute: &Path) -> Option<String> {
    let rel = absolute.strip_prefix(root).ok()?;
    Some(rel.to_string_lossy().replace('\\', "/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("conflux-ps-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/a.ts"), "x").unwrap();
        canonical(&dir).unwrap()
    }

    #[test]
    fn allows_paths_inside_and_new_files() {
        let root = temp_root();
        assert_eq!(resolve_within(&root, "src/a.ts").unwrap(), root.join("src").join("a.ts"));
        assert_eq!(resolve_within(&root, "").unwrap(), root);
        assert_eq!(resolve_within(&root, "src/new/deep.ts").unwrap(), root.join("src").join("new").join("deep.ts"));
        assert_eq!(resolve_within(&root, "src/../src/a.ts").unwrap(), root.join("src").join("a.ts"));
    }

    #[test]
    fn rejects_escapes_and_tricks() {
        let root = temp_root();
        for bad in ["../outside", "src/../../x", "C:/Windows/win.ini", "\\\\server\\share", "/etc/passwd", "a.txt:stream", "src/CON", "nul.txt", "x\0y"] {
            assert!(resolve_within(&root, bad).is_err(), "should reject {bad:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn rejects_junction_escape() {
        let root = temp_root();
        let outside = std::env::temp_dir().join(format!("conflux-out-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&outside).unwrap();
        let link = root.join("link");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &link.to_string_lossy(), &outside.to_string_lossy()])
            .output()
            .unwrap();
        if status.status.success() {
            assert!(resolve_within(&root, "link/secret.txt").is_err());
        }
    }
}
