//! Changesets between devices (docs/plans/multi-device-agents.md, slice 7, phase 2): what a
//! team run changed, recorded on this device and uploaded to the server before the run
//! finishes, so a teammate's agent on another device builds on the code itself.
//!
//! - [`Recorder`]: per file, the text **before the run first touched it** (`write_file` reads
//!   it right before writing; a file a command or MCP tool changed gets `HEAD`'s version when
//!   git tracks it, nothing when it did not exist before the call). The text after is read
//!   from disk when the changeset is built, so it is the run's last word on the file.
//! - [`build`]: one `create | modify | delete` per changed file, skipping unchanged ones.
//!   What must not leave the device is **withheld** (listed with a fixed reason, never sent):
//!   sensitive files (`.env*`, keys, credentials), content with a secret or this device's
//!   workspace path, binary or non-UTF-8 content, files over 512 KiB, and whatever exceeds the
//!   API's caps (50 files, 2 MiB of text).
//! - The local store: the upload outbox (`team_changeset_outbox`, retried when realtime comes
//!   back) and the changesets this device applied (`team_applied_changesets`).
//!
//! The path rules mirror the API (`apps/api/src/agents/changesets.ts`): a path that could hurt
//! a receiving device (`.git`, `.conflux`, `:`, reserved names, ...) is never sent and never
//! applied.

use std::collections::BTreeMap;
use std::path::Path;

use parking_lot::Mutex;
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};

use super::client::normalize_rel_path;
use super::sha256_hex;
use crate::db::{now_ms, Db};
use crate::domains::context::authorizer::is_sensitive_file;
use crate::fs::pathsafe;
use crate::services::redact;

/// API caps (`changesets.ts`).
pub const MAX_FILES: usize = 50;
pub const MAX_TEXT_BYTES: usize = 512 * 1024;
pub const MAX_TOTAL_BYTES: usize = 2 * 1024 * 1024;
pub const MAX_WITHHELD: usize = 100;
/// The server accepts an upload up to 24 h after its run completed.
pub const UPLOAD_GRACE_MS: i64 = 24 * 60 * 60 * 1000;
/// Files one run records (a runaway command cannot grow it without bound).
pub const MAX_RECORDED: usize = 1_000;

/// Why a changed file was not uploaded (`WITHHELD_REASONS` in `changesets.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Withheld {
    Sensitive,
    Secret,
    LocalPath,
    TooLarge,
    Binary,
    Limit,
    Other,
}

impl Withheld {
    pub fn as_str(self) -> &'static str {
        match self {
            Withheld::Sensitive => "sensitive",
            Withheld::Secret => "secret",
            Withheld::LocalPath => "local_path",
            Withheld::TooLarge => "too_large",
            Withheld::Binary => "binary",
            Withheld::Limit => "limit",
            Withheld::Other => "other",
        }
    }

    /// A reason from the server (teammate data): only the known values.
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "sensitive" => Withheld::Sensitive,
            "secret" => Withheld::Secret,
            "local_path" => Withheld::LocalPath,
            "too_large" => Withheld::TooLarge,
            "binary" => Withheld::Binary,
            "limit" => Withheld::Limit,
            "other" | "ignored" => Withheld::Other,
            _ => return None,
        })
    }

    /// For people and models: "a sensitive file (credentials, keys, .env)".
    pub fn describe(self) -> &'static str {
        match self {
            Withheld::Sensitive => "a sensitive file (credentials, keys, .env)",
            Withheld::Secret => "its content contains a secret",
            Withheld::LocalPath => "its content contains a local folder path",
            Withheld::TooLarge => "larger than 512 KiB",
            Withheld::Binary => "not a text file",
            Withheld::Limit => "over the 50-file or 2 MiB limit of one changeset",
            Withheld::Other => "its change could not be described",
        }
    }
}

// ------------------------------------------------------------------ path rules

/// `^(con|prn|aux|nul|conin$|conout$|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$`, case-insensitive.
fn windows_reserved(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or("").to_lowercase();
    if matches!(stem.as_str(), "con" | "prn" | "aux" | "nul" | "conin$" | "conout$") {
        return true;
    }
    let mut chars = stem.chars();
    let head: String = chars.by_ref().take(3).collect();
    let rest: Vec<char> = chars.collect();
    (head == "com" || head == "lpt") && rest.len() == 1 && (rest[0].is_ascii_digit() || matches!(rest[0], '¹' | '²' | '³'))
}

/// 8.3 short names Windows may give `.git` / `.conflux` (`GIT~1`, `CONFLU~1`).
fn short_name_alias(segment: &str) -> bool {
    let lower = segment.to_lowercase();
    let Some((name, n)) = lower.split_once('~') else { return false };
    (name == "git" || name == "conflu") && !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit())
}

/// Why `path` (already in the server's normalised form) must not be written on a teammate's
/// device, or `None` (`changesetPathProblem` in `changesets.ts`).
pub fn path_problem(path: &str) -> Option<&'static str> {
    if path.chars().any(char::is_control) {
        return Some("must not contain control characters");
    }
    if path.contains(':') {
        return Some("must not contain ':'");
    }
    if path.chars().any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*')) {
        return Some("must not contain < > \" | ? *");
    }
    for segment in path.split('/') {
        let lower = segment.to_lowercase();
        if lower == ".git" || lower == ".conflux" || short_name_alias(segment) {
            return Some("must not be inside .git or .conflux");
        }
        if segment.ends_with('.') || segment.ends_with(' ') {
            return Some("no segment may end with a dot or a space");
        }
        if windows_reserved(segment) {
            return Some("is a reserved name on Windows");
        }
    }
    None
}

/// `raw` when it is already a safe, normalised project-relative path; `None` otherwise.
pub fn safe_path(raw: &str) -> Option<String> {
    let normal = normalize_rel_path(raw)?;
    (normal == raw && path_problem(&normal).is_none()).then_some(normal)
}

const EXEC_DIRS: [&str; 4] = [".vscode", ".github", ".husky", ".devcontainer"];
const EXEC_NAMES: [&str; 16] = [
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    "cargo.lock",
    "poetry.lock",
    "pipfile.lock",
    "gemfile.lock",
    "composer.lock",
    "makefile",
    "gnumakefile",
    "dockerfile",
    "build.rs",
];
const EXEC_EXTENSIONS: [&str; 7] = [".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd"];

/// Files whose content can run code on the device that applies them (`isExecSensitive` in
/// `changesets.ts`). The server sends the flag; the device also checks it itself.
pub fn is_exec_sensitive(path: &str) -> bool {
    let segments: Vec<&str> = path.split('/').collect();
    let (dirs, base) = segments.split_at(segments.len().saturating_sub(1));
    if dirs.iter().any(|s| EXEC_DIRS.contains(&s.to_lowercase().as_str())) {
        return true;
    }
    let base = base.first().map(|b| b.to_lowercase()).unwrap_or_default();
    if EXEC_NAMES.contains(&base.as_str()) || base.starts_with("dockerfile.") || base.ends_with(".dockerfile") {
        return true;
    }
    if EXEC_EXTENSIONS.iter().any(|e| base.ends_with(e)) {
        return true;
    }
    base.find(".config.").is_some_and(|at| at > 0 && at + ".config.".len() < base.len())
}

// ------------------------------------------------------------------ local files

/// A file of the checkout, as text when it can be shared.
#[derive(Debug, Clone, PartialEq)]
pub enum Local {
    Absent,
    Text(String),
    /// Exists, but cannot be described as text (binary, too large, a folder, unreadable).
    Unreadable(Withheld),
}

/// Reads `rel` under `root` (inside the workspace only; links are resolved and must stay inside).
pub fn read_local(root: &Path, rel: &str) -> Local {
    let Ok(target) = pathsafe::resolve_within(root, rel) else { return Local::Unreadable(Withheld::Other) };
    let meta = match std::fs::metadata(&target) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Local::Absent,
        Err(_) => return Local::Unreadable(Withheld::Other),
    };
    if !meta.is_file() {
        return Local::Unreadable(Withheld::Other);
    }
    if meta.len() > MAX_TEXT_BYTES as u64 {
        return Local::Unreadable(Withheld::TooLarge);
    }
    match std::fs::read(&target) {
        Ok(bytes) => text_of(bytes),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Local::Absent,
        Err(_) => Local::Unreadable(Withheld::Other),
    }
}

fn text_of(bytes: Vec<u8>) -> Local {
    if bytes.len() > MAX_TEXT_BYTES {
        return Local::Unreadable(Withheld::TooLarge);
    }
    if bytes.contains(&0) {
        return Local::Unreadable(Withheld::Binary);
    }
    match String::from_utf8(bytes) {
        Ok(text) => Local::Text(text),
        Err(_) => Local::Unreadable(Withheld::Binary),
    }
}

/// `HEAD`'s version of `rel` as it would be checked out (line endings and filters applied),
/// for a file a command changed: `None` when git does not track it or is not available.
pub async fn git_head_text(root: &Path, rel: &str) -> Option<Local> {
    let spec = format!("HEAD:./{rel}");
    let timeout = std::time::Duration::from_secs(10);
    let captured = match crate::domains::git::cli::run_capture(&["cat-file", "--filters", &spec], root, timeout).await {
        Ok(c) => c,
        Err(_) => crate::domains::git::cli::run_capture(&["show", &spec], root, timeout).await.ok()?,
    };
    Some(text_of(captured.stdout.into_bytes()))
}

/// Line endings do not make a change (a checkout may use CRLF where the teammate's uses LF).
pub fn same_text(a: &str, b: &str) -> bool {
    a == b || a.replace("\r\n", "\n") == b.replace("\r\n", "\n")
}

/// The absolute workspace path in any slash form, also escaped as in a string literal.
pub fn mentions_path(root: &Path, text: &str) -> bool {
    let root = root.to_string_lossy().to_string();
    if root.is_empty() {
        return false;
    }
    let native = root.replace('/', "\\");
    [root.replace('\\', "/"), native.clone(), native.replace('\\', "\\\\")].iter().any(|form| text.contains(form.as_str()))
}

// ------------------------------------------------------------------ recorder

/// The text of a file before the run first changed it.
#[derive(Debug, Clone, PartialEq)]
pub enum Base {
    /// The file did not exist.
    Absent,
    Text(String),
    /// It existed, but its earlier text is not known (not tracked by git, binary, too large).
    Unknown(Withheld),
}

impl From<Local> for Base {
    fn from(l: Local) -> Self {
        match l {
            Local::Absent => Base::Absent,
            Local::Text(t) => Base::Text(t),
            Local::Unreadable(w) => Base::Unknown(w),
        }
    }
}

/// Files one run changed, keyed case-insensitively (the server compares paths that way).
#[derive(Default)]
pub struct Recorder {
    files: Mutex<BTreeMap<String, (String, Base)>>,
}

impl Recorder {
    pub fn is_recorded(&self, rel: &str) -> bool {
        normalize_rel_path(rel).is_some_and(|p| self.files.lock().contains_key(&p.to_lowercase()))
    }

    /// Records `rel`'s base on its first touch; later touches keep the first base.
    pub fn record(&self, rel: &str, base: Base) -> bool {
        let Some(path) = normalize_rel_path(rel) else { return false };
        let mut files = self.files.lock();
        let key = path.to_lowercase();
        if files.contains_key(&key) {
            return false;
        }
        if files.len() >= MAX_RECORDED {
            log::warn!("a team run changed more than {MAX_RECORDED} files; the rest are not shared");
            return false;
        }
        files.insert(key, (path, base));
        true
    }

    pub fn entries(&self) -> Vec<(String, Base)> {
        self.files.lock().values().cloned().collect()
    }

    pub fn is_empty(&self) -> bool {
        self.files.lock().is_empty()
    }
}

// ------------------------------------------------------------------ build

#[derive(Debug, Clone, PartialEq)]
pub struct FileOp {
    pub path: String,
    /// `create | modify | delete`
    pub op: &'static str,
    pub base: Option<String>,
    pub after: Option<String>,
}

impl FileOp {
    fn bytes(&self) -> usize {
        self.base.as_ref().map_or(0, String::len) + self.after.as_ref().map_or(0, String::len)
    }
}

/// What a run uploads: the changed files, and the ones withheld (path and reason only).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Built {
    pub files: Vec<FileOp>,
    pub withheld: Vec<(String, Withheld)>,
}

impl Built {
    pub fn is_empty(&self) -> bool {
        self.files.is_empty() && self.withheld.is_empty()
    }

    /// Moves `path` from the files to the withheld list (the server refused it).
    pub fn withhold(&mut self, path: &str, why: Withheld) -> bool {
        let Some(i) = self.files.iter().position(|f| f.path.eq_ignore_ascii_case(path)) else { return false };
        let f = self.files.remove(i);
        if self.withheld.len() < MAX_WITHHELD {
            self.withheld.push((f.path, why));
        }
        true
    }

    /// The upload body (`POST …/agent-runs/{runId}/changeset`). Texts are the device's own
    /// files, already checked; hashes are of the UTF-8 bytes (the server recomputes them).
    pub fn body(&self, kind: &str) -> Value {
        let files: Vec<Value> = self
            .files
            .iter()
            .map(|f| {
                let mut v = json!({ "path": f.path, "op": f.op });
                if let Some(b) = &f.base {
                    v["base_text"] = json!(b);
                    v["base_sha256"] = json!(sha256_hex(b));
                }
                if let Some(a) = &f.after {
                    v["after_text"] = json!(a);
                    v["after_sha256"] = json!(sha256_hex(a));
                }
                v
            })
            .collect();
        let withheld: Vec<Value> = self.withheld.iter().map(|(p, w)| json!({ "path": p, "reason": w.as_str() })).collect();
        json!({ "kind": kind, "files": files, "withheld": withheld })
    }
}

/// One file's change, or why it is withheld (`None` = unchanged, nothing to say).
fn change_of(root: &Path, path: &str, base: &Base, after: Local) -> Option<Result<FileOp, Withheld>> {
    let op = match (base, &after) {
        (Base::Absent, Local::Absent) => return None,
        (Base::Text(b), Local::Text(a)) if same_text(b, a) => return None,
        (_, Local::Unreadable(w)) => return Some(Err(*w)),
        (Base::Unknown(w), Local::Absent) => return Some(Err(if *w == Withheld::Other { Withheld::Other } else { *w })),
        (Base::Absent | Base::Unknown(_), Local::Text(a)) => FileOp { path: path.into(), op: "create", base: None, after: Some(a.clone()) },
        (Base::Text(b), Local::Text(a)) => FileOp { path: path.into(), op: "modify", base: Some(b.clone()), after: Some(a.clone()) },
        (Base::Text(b), Local::Absent) => FileOp { path: path.into(), op: "delete", base: Some(b.clone()), after: None },
    };
    if is_sensitive_file(path) {
        return Some(Err(Withheld::Sensitive));
    }
    let texts = [op.base.as_deref(), op.after.as_deref()];
    if texts.iter().flatten().any(|t| t.len() > MAX_TEXT_BYTES) {
        return Some(Err(Withheld::TooLarge));
    }
    if texts.iter().flatten().any(|t| t.contains('\0')) {
        return Some(Err(Withheld::Binary));
    }
    if texts.iter().flatten().any(|t| redact::has_secrets(t)) {
        return Some(Err(Withheld::Secret));
    }
    if texts.iter().flatten().any(|t| mentions_path(root, t)) {
        return Some(Err(Withheld::LocalPath));
    }
    Some(Ok(op))
}

/// Builds the run's changeset from what it recorded and the files on disk now.
pub fn build(root: &Path, mut entries: Vec<(String, Base)>) -> Built {
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut built = Built::default();
    let mut total = 0usize;
    for (path, base) in entries {
        // A path the server would refuse cannot even be listed as withheld.
        if safe_path(&path).is_none() {
            log::info!("a changed file with an unshareable path was left out of the changeset");
            continue;
        }
        let after = read_local(root, &path);
        let Some(change) = change_of(root, &path, &base, after) else { continue };
        let change = change.and_then(|op| {
            if built.files.len() >= MAX_FILES || total + op.bytes() > MAX_TOTAL_BYTES {
                Err(Withheld::Limit)
            } else {
                Ok(op)
            }
        });
        match change {
            Ok(op) => {
                total += op.bytes();
                built.files.push(op);
            }
            Err(why) if built.withheld.len() < MAX_WITHHELD => built.withheld.push((path, why)),
            Err(_) => log::info!("more than {MAX_WITHHELD} withheld files; the rest are not listed"),
        }
    }
    built
}

// ------------------------------------------------------------------ local store

/// An upload that could not reach the server, retried later with the same idempotency key.
#[derive(Debug, Clone, PartialEq)]
pub struct OutboxEntry {
    pub run_id: String,
    pub project_id: String,
    pub idempotency_key: String,
    pub body: Value,
    pub attempts: i64,
    pub created_at: i64,
}

pub fn outbox_put(db: &Db, project_id: &str, run_id: &str, key: &str, body: &Value) -> rusqlite::Result<()> {
    db.with(|c| {
        c.execute(
            "INSERT INTO team_changeset_outbox (run_id, project_id, idempotency_key, body_json, attempts, created_at)
             VALUES (?1, ?2, ?3, ?4, 0, ?5)
             ON CONFLICT(run_id) DO UPDATE SET idempotency_key = excluded.idempotency_key, body_json = excluded.body_json",
            params![run_id, project_id, key, body.to_string(), now_ms()],
        )
        .map(|_| ())
    })
}

pub fn outbox_list(db: &Db) -> rusqlite::Result<Vec<OutboxEntry>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT run_id, project_id, idempotency_key, body_json, attempts, created_at FROM team_changeset_outbox ORDER BY created_at")?;
        let rows = stmt.query_map([], |r| {
            let body: String = r.get(3)?;
            Ok(OutboxEntry {
                run_id: r.get(0)?,
                project_id: r.get(1)?,
                idempotency_key: r.get(2)?,
                body: serde_json::from_str(&body).unwrap_or(Value::Null),
                attempts: r.get(4)?,
                created_at: r.get(5)?,
            })
        })?;
        rows.collect()
    })
}

pub fn outbox_remove(db: &Db, run_id: &str) -> rusqlite::Result<()> {
    db.with(|c| c.execute("DELETE FROM team_changeset_outbox WHERE run_id = ?1", [run_id]).map(|_| ()))
}

pub fn outbox_attempted(db: &Db, run_id: &str) -> rusqlite::Result<()> {
    db.with(|c| c.execute("UPDATE team_changeset_outbox SET attempts = attempts + 1 WHERE run_id = ?1", [run_id]).map(|_| ()))
}

/// What this device did with a teammate's changeset, per workspace.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppliedRecord {
    pub changeset_id: String,
    pub workspace_id: String,
    pub project_id: String,
    /// `done` (every file reached a final state) or `incomplete` (some were not approved or
    /// their claim could not be confirmed: a later run tries again).
    pub status: String,
    /// `[{ path, outcome, reason? }]`
    pub files: Value,
    pub applied_at: i64,
}

pub fn applied_get(db: &Db, workspace_id: &str, changeset_id: &str) -> rusqlite::Result<Option<AppliedRecord>> {
    db.with(|c| {
        c.query_row(
            "SELECT changeset_id, workspace_id, project_id, status, files_json, applied_at FROM team_applied_changesets WHERE workspace_id = ?1 AND changeset_id = ?2",
            [workspace_id, changeset_id],
            applied_row,
        )
        .optional()
    })
}

pub fn applied_for_project(db: &Db, project_id: &str) -> rusqlite::Result<Vec<AppliedRecord>> {
    db.with(|c| {
        let mut stmt = c.prepare(
            "SELECT changeset_id, workspace_id, project_id, status, files_json, applied_at FROM team_applied_changesets WHERE project_id = ?1 ORDER BY applied_at DESC LIMIT 500",
        )?;
        let rows = stmt.query_map([project_id], applied_row)?;
        rows.collect()
    })
}

fn applied_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<AppliedRecord> {
    let files: String = r.get(4)?;
    Ok(AppliedRecord {
        changeset_id: r.get(0)?,
        workspace_id: r.get(1)?,
        project_id: r.get(2)?,
        status: r.get(3)?,
        files: serde_json::from_str(&files).unwrap_or(Value::Array(vec![])),
        applied_at: r.get(5)?,
    })
}

pub fn applied_put(db: &Db, record: &AppliedRecord) -> rusqlite::Result<()> {
    db.with(|c| {
        c.execute(
            "INSERT INTO team_applied_changesets (changeset_id, workspace_id, project_id, status, files_json, applied_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(workspace_id, changeset_id) DO UPDATE SET status = excluded.status, files_json = excluded.files_json, applied_at = excluded.applied_at",
            params![record.changeset_id, record.workspace_id, record.project_id, record.status, record.files.to_string(), record.applied_at],
        )
        .map(|_| ())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::checks::testing::temp_dir;

    fn write(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    #[test]
    fn path_rules_match_the_api() {
        for ok in ["src/a.ts", "a/b/c.json", "README.md", ".github2/x", "docs/con-tents.md", "my.git/x", "lpt10.txt"] {
            assert!(safe_path(ok).is_some(), "{ok}");
        }
        for bad in [
            "../x", "/etc/passwd", "C:/x", "c:\\x", "\\\\server\\share", "a//b", "a/./b", ".git/config", "src/.GIT/hooks/pre-commit", ".conflux/policy.json",
            "GIT~1/config", "CONFLU~2/x", "a:b", "src/x.ts:stream", "CON", "nul.txt", "com1", "LPT3.log", "a./b", "a /b", "x?.ts", "a\u{1}b", "src\\a.ts",
        ] {
            assert!(safe_path(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn exec_sensitive_list_matches_the_api() {
        for yes in [
            ".vscode/tasks.json", "a/.github/workflows/ci.yml", ".husky/pre-commit", "package.json", "web/pnpm-lock.yaml", "Cargo.lock", "Makefile", "Dockerfile",
            "Dockerfile.dev", "api.dockerfile", "build.rs", "scripts/x.sh", "run.PS1", "x.cmd", "vite.config.ts", "eslint.config.js",
        ] {
            assert!(is_exec_sensitive(yes), "{yes}");
        }
        for no in ["src/package.ts", "src/config.ts", "config.json", ".config.", "a.config", "docs/vscode.md", "src/build.ts", "README.md"] {
            assert!(!is_exec_sensitive(no), "{no}");
        }
    }

    #[test]
    fn the_recorder_keeps_the_first_base_case_insensitively() {
        let r = Recorder::default();
        assert!(r.record("src/A.ts", Base::Text("one".into())));
        assert!(!r.record("./src/a.ts", Base::Text("two".into())), "a later touch keeps the first base");
        assert!(r.is_recorded("src\\a.ts"));
        assert!(!r.record("/abs/x.ts", Base::Absent), "absolute paths are never recorded");
        assert_eq!(r.entries(), vec![("src/A.ts".to_string(), Base::Text("one".into()))]);
    }

    #[test]
    fn builds_create_modify_delete_and_skips_unchanged_files() {
        let root = temp_dir("conflux-cs-build");
        write(&root, "src/new.ts", "export const a = 1;\n");
        write(&root, "src/mod.ts", "after\n");
        write(&root, "src/same.ts", "same\r\n");
        let entries = vec![
            ("src/new.ts".to_string(), Base::Absent),
            ("src/mod.ts".to_string(), Base::Text("before\n".into())),
            ("src/gone.ts".to_string(), Base::Text("old\n".into())),
            ("src/same.ts".to_string(), Base::Text("same\n".into())),
            ("src/never.ts".to_string(), Base::Absent),
        ];
        let built = build(&root, entries);
        assert_eq!(
            built.files,
            vec![
                FileOp { path: "src/gone.ts".into(), op: "delete", base: Some("old\n".into()), after: None },
                FileOp { path: "src/mod.ts".into(), op: "modify", base: Some("before\n".into()), after: Some("after\n".into()) },
                FileOp { path: "src/new.ts".into(), op: "create", base: None, after: Some("export const a = 1;\n".into()) },
            ]
        );
        assert!(built.withheld.is_empty());
        let body = built.body("complete");
        assert_eq!(body["kind"], "complete");
        assert_eq!(body["files"][0], json!({ "path": "src/gone.ts", "op": "delete", "base_text": "old\n", "base_sha256": sha256_hex("old\n") }));
        assert_eq!(body["files"][2]["after_sha256"], sha256_hex("export const a = 1;\n"));
        assert!(body["files"][2].get("base_text").is_none());
        // No absolute path anywhere in what leaves the device.
        assert!(!body.to_string().contains(&root.to_string_lossy().replace('\\', "\\\\").to_string()));
        assert!(!body.to_string().contains(&root.to_string_lossy().replace('\\', "/").to_string()));
    }

    #[test]
    fn withholds_what_must_not_leave_the_device_with_a_fixed_reason() {
        let root = temp_dir("conflux-cs-withheld");
        write(&root, ".env.local", "API=1\n");
        write(&root, "src/key.ts", "const k = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';\n");
        let local = format!("const root = {:?};\n", root.to_string_lossy());
        write(&root, "src/path.ts", &local);
        write(&root, "src/bin.dat", "a\0b");
        std::fs::write(root.join("src/latin.txt"), [0x66, 0x6f, 0xe9]).unwrap();
        write(&root, "src/big.txt", &"x".repeat(MAX_TEXT_BYTES + 1));
        let entries = [".env.local", "src/key.ts", "src/path.ts", "src/bin.dat", "src/latin.txt", "src/big.txt"].iter().map(|p| (p.to_string(), Base::Absent)).collect();
        let built = build(&root, entries);
        assert!(built.files.is_empty(), "{:?}", built.files);
        let reasons: Vec<(&str, &str)> = built.withheld.iter().map(|(p, w)| (p.as_str(), w.as_str())).collect();
        assert_eq!(
            reasons,
            vec![(".env.local", "sensitive"), ("src/big.txt", "too_large"), ("src/bin.dat", "binary"), ("src/key.ts", "secret"), ("src/latin.txt", "binary"), ("src/path.ts", "local_path")]
        );
        let body = built.body("complete").to_string();
        assert!(!body.contains("ghp_") && !body.contains("API=1"), "withheld content never leaves: {body}");
    }

    #[test]
    fn caps_files_and_bytes_and_withholds_the_rest_as_over_the_limit() {
        let root = temp_dir("conflux-cs-caps");
        let mut entries = Vec::new();
        for i in 0..(MAX_FILES + 2) {
            write(&root, &format!("f{i:03}.txt"), "x\n");
            entries.push((format!("f{i:03}.txt"), Base::Absent));
        }
        let built = build(&root, entries);
        assert_eq!(built.files.len(), MAX_FILES);
        assert_eq!(built.withheld, vec![("f050.txt".to_string(), Withheld::Limit), ("f051.txt".to_string(), Withheld::Limit)]);

        let root = temp_dir("conflux-cs-bytes");
        let mut entries = Vec::new();
        let chunk = "y".repeat(MAX_TEXT_BYTES - 10);
        for i in 0..5 {
            write(&root, &format!("b{i}.txt"), &chunk);
            entries.push((format!("b{i}.txt"), Base::Absent));
        }
        let built = build(&root, entries);
        assert_eq!(built.files.len(), 4, "4 × ~512 KiB fit in 2 MiB, the fifth does not");
        assert_eq!(built.withheld, vec![("b4.txt".to_string(), Withheld::Limit)]);
    }

    #[test]
    fn a_file_the_server_refuses_moves_to_withheld() {
        let mut built = Built { files: vec![FileOp { path: "src/A.ts".into(), op: "create", base: None, after: Some("x".into()) }], withheld: vec![] };
        assert!(built.withhold("src/a.ts", Withheld::Secret));
        assert!(built.files.is_empty());
        assert_eq!(built.withheld, vec![("src/A.ts".to_string(), Withheld::Secret)]);
        assert!(!built.withhold("src/other.ts", Withheld::Secret));
    }

    #[test]
    fn the_outbox_and_applied_records_round_trip() {
        let db = Db::memory().unwrap();
        outbox_put(&db, "proj_1", "run_1", "chs-run_1", &json!({ "kind": "complete" })).unwrap();
        outbox_put(&db, "proj_1", "run_1", "chs-run_1-1", &json!({ "kind": "complete", "files": [] })).unwrap();
        outbox_attempted(&db, "run_1").unwrap();
        let rows = outbox_list(&db).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!((rows[0].idempotency_key.as_str(), rows[0].attempts), ("chs-run_1-1", 1));
        outbox_remove(&db, "run_1").unwrap();
        assert!(outbox_list(&db).unwrap().is_empty());

        let rec = AppliedRecord { changeset_id: "chs_1".into(), workspace_id: "ws1".into(), project_id: "proj_1".into(), status: "done".into(), files: json!([]), applied_at: 5 };
        applied_put(&db, &rec).unwrap();
        applied_put(&db, &AppliedRecord { status: "incomplete".into(), ..rec.clone() }).unwrap();
        assert_eq!(applied_get(&db, "ws1", "chs_1").unwrap().unwrap().status, "incomplete");
        assert!(applied_get(&db, "ws2", "chs_1").unwrap().is_none());
        assert_eq!(applied_for_project(&db, "proj_1").unwrap().len(), 1);
    }
}
