//! The explorer's file actions: create, rename and delete files and folders in the open
//! workspace (`workspace:createFile`, `createDirectory`, `renamePath`, `deletePath`).
//!
//! Every path is relative to the workspace root and goes through [`resolve_entry`]:
//!   - each segment must be a valid Windows file name (no `\ / : * ? " < > |`, control
//!     characters, trailing dot or space, reserved device names, `.` or `..`);
//!   - the workspace root itself and anything in `.git` are refused;
//!   - the parent folder is resolved with [`resolve_within`] (symlinks followed, confined to the
//!     root), while the last segment is kept as it is, so a symlink or junction is acted on as
//!     the link itself and never as its target. A delete never follows a link out of the
//!     workspace, and a recursive delete only ever runs on a real folder inside it.

use std::path::{Path, PathBuf};

use crate::error::{IpcError, IpcResult};

use super::pathsafe::{self, resolve_within};

/// The longest file or folder name (NTFS and most file systems allow 255).
pub const MAX_NAME_CHARS: usize = 255;
const INVALID_CHARS: [char; 9] = ['<', '>', ':', '"', '/', '\\', '|', '?', '*'];

/// Why `name` cannot be a file or folder name, if it cannot.
pub fn name_problem(name: &str) -> Option<&'static str> {
    if name.trim().is_empty() {
        return Some("A file or folder name must be provided.");
    }
    if name == "." || name == ".." {
        return Some("\".\" and \"..\" are not valid file or folder names.");
    }
    if name.chars().count() > MAX_NAME_CHARS {
        return Some("The name is too long.");
    }
    if name.chars().any(|c| INVALID_CHARS.contains(&c) || c.is_control()) {
        return Some("A name cannot contain \\ / : * ? \" < > | or control characters.");
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Some("A name cannot end with a dot or a space.");
    }
    if pathsafe::is_reserved(name) {
        return Some("That name is reserved by Windows.");
    }
    None
}

/// A file or folder the explorer acts on.
#[derive(Debug)]
pub struct Entry {
    /// Absolute path: the canonical parent folder joined with the (unresolved) name.
    pub absolute: PathBuf,
    /// Workspace-relative, forward slashes, as it is on disk up to the parent.
    pub relative: String,
}

fn is_git_dir(segment: &str) -> bool {
    segment.eq_ignore_ascii_case(".git")
}

/// Resolves `relative` for a create, rename or delete (see the module comment).
pub fn resolve_entry(root: &Path, relative: &str) -> IpcResult<Entry> {
    if relative.len() > 4096 {
        return Err(IpcError::invalid("The path is too long."));
    }
    if relative.starts_with('/') || relative.starts_with('\\') || Path::new(relative).is_absolute() {
        return Err(IpcError::unauthorized("Absolute paths are not allowed; provide a path relative to the workspace root."));
    }
    let segments: Vec<&str> = relative.split(['/', '\\']).filter(|s| !s.is_empty()).collect();
    let Some((name, parents)) = segments.split_last() else {
        return Err(IpcError::unauthorized("The workspace folder itself cannot be created, renamed or deleted."));
    };
    for segment in &segments {
        if let Some(problem) = name_problem(segment) {
            return Err(IpcError::invalid(problem));
        }
    }
    if segments.iter().any(|s| is_git_dir(s)) {
        return Err(IpcError::unauthorized("The .git folder is managed by Git and cannot be changed here."));
    }
    let real_root = pathsafe::canonical(root).map_err(|_| IpcError::not_found("The workspace folder is not accessible."))?;
    let parent = resolve_within(&real_root, &parents.join("/"))?;
    let absolute = parent.join(name);
    // The parent may have been reached through a link: judge where it really is.
    let relative = pathsafe::to_relative(&real_root, &absolute)
        .filter(|r| !r.is_empty())
        .ok_or_else(|| IpcError::unauthorized("Resolved path escapes the workspace root."))?;
    if relative.split('/').next().is_some_and(is_git_dir) {
        return Err(IpcError::unauthorized("The .git folder is managed by Git and cannot be changed here."));
    }
    Ok(Entry { absolute, relative })
}

/// Whether anything (file, folder or link, even a broken one) is at `path`.
fn exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

fn already_exists(relative: &str) -> IpcError {
    let name = relative.rsplit('/').next().unwrap_or(relative);
    IpcError::conflict(format!("A file or folder named \"{name}\" already exists at this location."))
}

/// Creates the folders above `entry` (nested names such as `src/components/card.js`).
fn create_parents(entry: &Entry) -> IpcResult<()> {
    let Some(parent) = entry.absolute.parent() else { return Ok(()) };
    if parent.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(parent).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists || parent.is_file() {
            IpcError::conflict("A file is in the way of a folder in that path.")
        } else {
            e.into()
        }
    })
}

/// A file or folder that was created: its workspace-relative path.
#[derive(Debug)]
pub struct Created {
    pub relative: String,
    pub modified_at: f64,
}

/// Creates an empty file (and the folders above it). Fails if anything is already there.
pub fn create_file(root: &Path, relative: &str) -> IpcResult<Created> {
    let entry = resolve_entry(root, relative)?;
    if exists(&entry.absolute) {
        return Err(already_exists(&entry.relative));
    }
    create_parents(&entry)?;
    std::fs::OpenOptions::new().write(true).create_new(true).open(&entry.absolute).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists { already_exists(&entry.relative) } else { e.into() }
    })?;
    let modified_at = super::mtime_ms(&entry.absolute).unwrap_or_else(|| crate::db::now_ms() as f64);
    Ok(Created { relative: entry.relative, modified_at })
}

/// Creates a folder (and the folders above it). Fails if anything is already there.
pub fn create_directory(root: &Path, relative: &str) -> IpcResult<Created> {
    let entry = resolve_entry(root, relative)?;
    if exists(&entry.absolute) {
        return Err(already_exists(&entry.relative));
    }
    create_parents(&entry)?;
    std::fs::create_dir(&entry.absolute).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists { already_exists(&entry.relative) } else { e.into() }
    })?;
    let modified_at = super::mtime_ms(&entry.absolute).unwrap_or_else(|| crate::db::now_ms() as f64);
    Ok(Created { relative: entry.relative, modified_at })
}

/// A rename that happened.
#[derive(Debug)]
pub struct Renamed {
    pub from: String,
    pub to: String,
    pub is_directory: bool,
}

fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) { a.to_lowercase() == b.to_lowercase() } else { a == b }
}

/// Renames or moves `from` to `to`, both inside the workspace. A link is moved as the link.
/// Fails if `to` exists (a change of letter case only is allowed on Windows), or if a folder
/// would move into itself.
pub fn rename_path(root: &Path, from: &str, to: &str) -> IpcResult<Renamed> {
    let source = resolve_entry(root, from)?;
    let target = resolve_entry(root, to)?;
    let meta = std::fs::symlink_metadata(&source.absolute).map_err(|_| IpcError::not_found("The file or folder no longer exists."))?;
    let is_directory = meta.is_dir();
    if source.relative == target.relative {
        return Ok(Renamed { from: source.relative, to: target.relative, is_directory });
    }
    let case_only = same_path(&source.relative, &target.relative);
    if exists(&target.absolute) && !case_only {
        return Err(already_exists(&target.relative));
    }
    let inside = |child: &str, parent: &str| {
        let prefix = format!("{parent}/");
        if cfg!(windows) { child.to_lowercase().starts_with(&prefix.to_lowercase()) } else { child.starts_with(&prefix) }
    };
    if is_directory && inside(&target.relative, &source.relative) {
        return Err(IpcError::invalid("A folder cannot be moved into itself."));
    }
    create_parents(&target)?;
    std::fs::rename(&source.absolute, &target.absolute)?;
    Ok(Renamed { from: source.relative, to: target.relative, is_directory })
}

/// What a delete removed.
#[derive(Debug, PartialEq, Eq)]
pub enum Deleted {
    File,
    /// A folder with everything in it.
    Directory,
    /// A symlink or junction (only the link: never what it points to).
    Link,
}

/// Deletes a file, a folder with its contents, or a link (the link itself).
pub fn delete_path(root: &Path, relative: &str) -> IpcResult<(String, Deleted)> {
    let entry = resolve_entry(root, relative)?;
    let meta = std::fs::symlink_metadata(&entry.absolute).map_err(|_| IpcError::not_found("The file or folder no longer exists."))?;
    let kind = if meta.file_type().is_symlink() {
        // A directory link (symlink or junction) is removed with remove_dir on Windows: that
        // removes the link, not the folder it points to.
        std::fs::remove_file(&entry.absolute).or_else(|_| std::fs::remove_dir(&entry.absolute))?;
        Deleted::Link
    } else if meta.is_dir() {
        // `entry.absolute` is a real folder inside the workspace (its parent is canonical and
        // confined, and it is not a link); remove_dir_all does not follow links inside it.
        std::fs::remove_dir_all(&entry.absolute)?;
        Deleted::Directory
    } else {
        std::fs::remove_file(&entry.absolute)?;
        Deleted::File
    };
    Ok((entry.relative, kind))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("conflux-mut-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join(".git/HEAD"), "ref: refs/heads/main").unwrap();
        std::fs::write(dir.join("src/a.ts"), "a").unwrap();
        pathsafe::canonical(&dir).unwrap()
    }

    #[cfg(windows)]
    fn outside_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("conflux-mut-out-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("keep.txt"), "keep").unwrap();
        dir
    }

    /// Paths every action must refuse: outside the root, the root itself, `.git`, bad names.
    const REFUSED: [&str; 14] = [
        "",
        "/",
        "../outside.txt",
        "src/../../outside.txt",
        "C:/Windows/x.txt",
        "\\\\server\\share\\x",
        ".git",
        ".git/config",
        "src/.GIT/x",
        "a<b.txt",
        "trailing.",
        "src/CON",
        "x\0y",
        "a:stream",
    ];

    #[test]
    fn names_are_checked_like_windows() {
        for ok in ["a.ts", ".env", "card.test.js", "My File (1).md", "ünïcode.txt"] {
            assert_eq!(name_problem(ok), None, "{ok}");
        }
        for bad in ["", "  ", ".", "..", "a/b", "a\\b", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b", "x\u{1}", "end.", "end ", "CON", "nul.txt", "LPT1"] {
            assert!(name_problem(bad).is_some(), "{bad:?}");
        }
        assert!(name_problem(&"x".repeat(256)).is_some());
    }

    #[test]
    fn create_file_happy_nested_and_exists() {
        let root = temp_root();
        let created = create_file(&root, "notes.md").unwrap();
        assert_eq!(created.relative, "notes.md");
        assert!(root.join("notes.md").is_file());
        assert!(created.modified_at > 0.0);
        // Nested: the folders above are created too, like VS Code.
        assert_eq!(create_file(&root, "src/components/card.js").unwrap().relative, "src/components/card.js");
        assert!(root.join("src/components/card.js").is_file());
        // Never overwrites: a file or a folder already there is a conflict.
        assert_eq!(create_file(&root, "src/a.ts").unwrap_err().code, "CONFLICT");
        assert_eq!(std::fs::read_to_string(root.join("src/a.ts")).unwrap(), "a");
        assert_eq!(create_file(&root, "src").unwrap_err().code, "CONFLICT");
        // A file in the way of a folder.
        assert_eq!(create_file(&root, "src/a.ts/x.ts").unwrap_err().code, "CONFLICT");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn create_directory_happy_nested_and_exists() {
        let root = temp_root();
        assert_eq!(create_directory(&root, "lib").unwrap().relative, "lib");
        assert!(root.join("lib").is_dir());
        assert_eq!(create_directory(&root, "lib/a/b").unwrap().relative, "lib/a/b");
        assert!(root.join("lib/a/b").is_dir());
        assert_eq!(create_directory(&root, "lib").unwrap_err().code, "CONFLICT");
        assert_eq!(create_directory(&root, "src/a.ts").unwrap_err().code, "CONFLICT");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn every_action_refuses_outside_root_git_and_bad_names() {
        let root = temp_root();
        for bad in REFUSED {
            assert!(create_file(&root, bad).is_err(), "createFile {bad:?}");
            assert!(create_directory(&root, bad).is_err(), "createDirectory {bad:?}");
            assert!(delete_path(&root, bad).is_err(), "deletePath {bad:?}");
            assert!(rename_path(&root, "src/a.ts", bad).is_err(), "renamePath to {bad:?}");
            assert!(rename_path(&root, bad, "moved.txt").is_err(), "renamePath from {bad:?}");
        }
        // The root and .git are refused as unauthorized, not merely invalid.
        assert_eq!(delete_path(&root, "").unwrap_err().code, "UNAUTHORIZED");
        assert_eq!(delete_path(&root, ".git").unwrap_err().code, "UNAUTHORIZED");
        assert_eq!(create_file(&root, ".git/hooks/pre-commit").unwrap_err().code, "UNAUTHORIZED");
        assert_eq!(rename_path(&root, ".git", "git-backup").unwrap_err().code, "UNAUTHORIZED");
        // Nothing was touched.
        assert!(root.join(".git/HEAD").is_file());
        assert!(root.join("src/a.ts").is_file());
        assert!(!root.parent().unwrap().join("outside.txt").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn rename_happy_case_only_exists_and_into_itself() {
        let root = temp_root();
        let renamed = rename_path(&root, "src/a.ts", "src/b.ts").unwrap();
        assert_eq!((renamed.from.as_str(), renamed.to.as_str(), renamed.is_directory), ("src/a.ts", "src/b.ts", false));
        assert!(!root.join("src/a.ts").exists());
        assert_eq!(std::fs::read_to_string(root.join("src/b.ts")).unwrap(), "a");
        // A move into a new folder creates it.
        rename_path(&root, "src/b.ts", "lib/deep/b.ts").unwrap();
        assert!(root.join("lib/deep/b.ts").is_file());
        // A folder with its contents.
        let folder = rename_path(&root, "lib", "pkg").unwrap();
        assert!(folder.is_directory);
        assert!(root.join("pkg/deep/b.ts").is_file());
        // The name is taken.
        std::fs::write(root.join("taken.ts"), "t").unwrap();
        assert_eq!(rename_path(&root, "pkg/deep/b.ts", "taken.ts").unwrap_err().code, "CONFLICT");
        assert_eq!(std::fs::read_to_string(root.join("taken.ts")).unwrap(), "t");
        // A folder cannot move into itself.
        assert_eq!(rename_path(&root, "pkg", "pkg/inner/pkg").unwrap_err().code, "INVALID_PAYLOAD");
        // Gone already.
        assert_eq!(rename_path(&root, "missing.ts", "x.ts").unwrap_err().code, "NOT_FOUND");
        // A change of letter case only (allowed on a case-insensitive file system).
        rename_path(&root, "taken.ts", "Taken.ts").unwrap();
        let names: Vec<String> = std::fs::read_dir(&root).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert!(names.contains(&"Taken.ts".to_string()), "{names:?}");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn delete_file_and_folder_recursively() {
        let root = temp_root();
        std::fs::create_dir_all(root.join("src/nested/deeper")).unwrap();
        std::fs::write(root.join("src/nested/deeper/x.ts"), "x").unwrap();
        assert_eq!(delete_path(&root, "src/a.ts").unwrap(), ("src/a.ts".to_string(), Deleted::File));
        assert!(!root.join("src/a.ts").exists());
        assert_eq!(delete_path(&root, "src/nested").unwrap(), ("src/nested".to_string(), Deleted::Directory));
        assert!(!root.join("src/nested").exists());
        assert!(root.join("src").is_dir());
        assert_eq!(delete_path(&root, "src/nested").unwrap_err().code, "NOT_FOUND");
        let _ = std::fs::remove_dir_all(root);
    }

    /// Makes `link` point at `target` (a junction: no admin rights needed). False if the
    /// machine cannot make one.
    #[cfg(windows)]
    fn junction(link: &Path, target: &Path) -> bool {
        std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &link.to_string_lossy(), &target.to_string_lossy()])
            .output()
            .is_ok_and(|o| o.status.success())
    }

    #[cfg(windows)]
    #[test]
    fn links_are_acted_on_as_links_and_never_followed_out() {
        let root = temp_root();
        let outside = outside_dir();
        if !junction(&root.join("out"), &outside) {
            return;
        }
        // Nothing can be created, renamed or deleted through the link.
        assert!(create_file(&root, "out/evil.txt").is_err());
        assert!(create_directory(&root, "out/evil").is_err());
        assert!(delete_path(&root, "out/keep.txt").is_err());
        assert!(rename_path(&root, "out/keep.txt", "stolen.txt").is_err());
        assert!(rename_path(&root, "src/a.ts", "out/a.ts").is_err());
        assert!(!outside.join("evil.txt").exists() && !outside.join("a.ts").exists());
        // Deleting the link removes only the link.
        assert_eq!(delete_path(&root, "out").unwrap().1, Deleted::Link);
        assert!(!root.join("out").exists());
        assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "keep");

        // A link into .git is refused like .git itself.
        if junction(&root.join("gitlink"), &root.join(".git")) {
            assert_eq!(create_file(&root, "gitlink/hooks/x").unwrap_err().code, "UNAUTHORIZED");
            assert_eq!(delete_path(&root, "gitlink/HEAD").unwrap_err().code, "UNAUTHORIZED");
            assert!(root.join(".git/HEAD").is_file());
        }
        let _ = std::fs::remove_dir_all(outside);
        let _ = std::fs::remove_dir_all(root);
    }
}
