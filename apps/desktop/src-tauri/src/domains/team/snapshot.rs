//! Project snapshots: "Get project files from a teammate" (docs/plans/multi-device-agents.md,
//! "Project snapshots"; API `apps/api/src/agents/snapshotRoutes.ts`).
//!
//! - [`walk`]: the files of the open workspace a member can share, with every file that is
//!   not shared listed with its reason (sensitive names, secrets, this device's absolute path,
//!   binaries, large files, unsafe paths, the caps). `.git`, `.conflux`, build and dependency
//!   folders are skipped (listed once as `ignored`), `.gitignore`d files are skipped, links are
//!   never followed out of the root.
//! - [`publish_folder`] / [`fetch`]: the API calls (content-addressed, chunked uploads; every
//!   downloaded text verified against its sha256).
//! - [`to_changeset`] + [`SyncBase`]: an import is the snapshot as a changeset from what this
//!   folder last synced from that teammate, so `apply.rs` decides every file with the changeset
//!   rules (never overwrite local work; three-way merge; conflicts kept aside; deletes only of
//!   unchanged files). The IPC channels (`snapshot_ipc.rs`) and the agent tool
//!   (`sync_project_from_teammate`, `agent::runtime`) add policy, claims, approvals and audit.
//!
//! Teammate content is data: nothing in it is ever interpreted.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::apply::FileResult;
use super::changeset::{is_exec_sensitive, mentions_path, path_problem, read_local, Local, Withheld, MAX_TEXT_BYTES};
use super::client::{clean_text, normalize_rel_path, valid_id, IncomingChangeset, IncomingFile, TeamClient, TeamError, WithheldFile, MAX_NAME};
use super::sha256_hex;
use crate::domains::context::authorizer::is_sensitive_file;
use crate::fs::pathsafe;
use crate::services::redact;

/// API caps (`snapshotRoutes.ts`).
pub const MAX_FILES: usize = 3_000;
pub const MAX_TOTAL_BYTES: usize = 50 * 1024 * 1024;
pub const MAX_WITHHELD: usize = 2_000;

/// Folders never shared: repositories, CONFLUX state, dependencies and build output.
pub const IGNORED_DIRS: [&str; 22] = [
    ".git",
    ".conflux",
    "node_modules",
    "dist",
    "build",
    "out",
    "target",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".cache",
    ".parcel-cache",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    "coverage",
    ".gradle",
    ".idea",
    "bower_components",
];

pub fn is_ignored_dir(name: &str) -> bool {
    IGNORED_DIRS.iter().any(|d| d.eq_ignore_ascii_case(name))
}

/// A file a member shares: the exact text (byte-equal; line endings kept).
#[derive(Debug, Clone, PartialEq)]
pub struct SnapshotFile {
    pub path: String,
    pub sha256: String,
    pub size: usize,
    pub exec_sensitive: bool,
    pub text: String,
}

#[derive(Debug, Clone, Default)]
pub struct Walked {
    pub files: Vec<SnapshotFile>,
    /// Path and reason (`WITHHELD_REASONS`); ignored folders appear once with `ignored`.
    pub withheld: Vec<(String, &'static str)>,
    pub total_bytes: usize,
}

/// Why `text` at `path` is not shared, or None.
fn withheld_text(root: &Path, path: &str, text: &str) -> Option<Withheld> {
    if text.contains('\0') {
        return Some(Withheld::Binary);
    }
    if redact::has_secrets(text) {
        return Some(Withheld::Secret);
    }
    if mentions_path(root, text) {
        return Some(Withheld::LocalPath);
    }
    let _ = path;
    None
}

/// The shareable files of `root` (sorted by path) and what is withheld.
pub fn walk(root: &Path) -> Walked {
    let mut out = Walked::default();
    // Ignored folders are pruned (never descended into) and listed once.
    let ignored_dirs = std::sync::Arc::new(parking_lot::Mutex::new(BTreeSet::new()));
    let mut builder = ignore::WalkBuilder::new(root);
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
    let filter_root = root.to_path_buf();
    let pruned = ignored_dirs.clone();
    builder.filter_entry(move |entry| {
        if entry.depth() == 0 || !entry.file_type().is_some_and(|t| t.is_dir()) {
            return true;
        }
        if !is_ignored_dir(&entry.file_name().to_string_lossy()) {
            return true;
        }
        if let Some(rel) = pathsafe::to_relative(&filter_root, entry.path()) {
            pruned.lock().insert(rel);
        }
        false
    });
    let mut paths = Vec::new();
    for entry in builder.build().flatten() {
        let Some(rel) = pathsafe::to_relative(root, entry.path()) else { continue };
        if rel.is_empty() {
            continue;
        }
        let Some(kind) = entry.file_type() else { continue };
        // Links are never followed (and never shared): a link could point out of the root.
        if kind.is_symlink() {
            out.withheld.push((rel, Withheld::Other.as_str()));
            continue;
        }
        if kind.is_dir() {
            continue;
        }
        paths.push(rel);
    }
    paths.sort();
    for path in paths {
        if path_problem(&path).is_some() {
            out.withheld.push((path, Withheld::Other.as_str()));
            continue;
        }
        if is_sensitive_file(&path) {
            out.withheld.push((path, Withheld::Sensitive.as_str()));
            continue;
        }
        let text = match read_local(root, &path) {
            Local::Text(t) => t,
            Local::Absent => continue,
            Local::Unreadable(w) => {
                out.withheld.push((path, w.as_str()));
                continue;
            }
        };
        if let Some(w) = withheld_text(root, &path, &text) {
            out.withheld.push((path, w.as_str()));
            continue;
        }
        if out.files.len() >= MAX_FILES || out.total_bytes + text.len() > MAX_TOTAL_BYTES {
            out.withheld.push((path, Withheld::Limit.as_str()));
            continue;
        }
        out.total_bytes += text.len();
        out.files.push(SnapshotFile {
            sha256: sha256_hex(&text),
            size: text.len(),
            exec_sensitive: is_exec_sensitive(&path),
            path,
            text,
        });
    }
    let mut withheld: Vec<(String, &'static str)> = std::mem::take(&mut *ignored_dirs.lock()).into_iter().map(|d| (d, "ignored")).collect();
    withheld.append(&mut out.withheld);
    withheld.truncate(MAX_WITHHELD);
    out.withheld = withheld;
    out
}


// ------------------------------------------------------------------ the API (snapshotRoutes.ts)

/// Who published a snapshot (teammate data, cleaned).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotAuthor {
    pub user_id: String,
    pub name: Option<String>,
}

impl SnapshotAuthor {
    /// "Bob" (the first name), or "A teammate".
    pub fn first_name(&self) -> String {
        self.name.as_deref().and_then(|n| n.split_whitespace().next()).map(str::to_string).unwrap_or_else(|| "A teammate".into())
    }
}

/// A published snapshot's metadata (no contents).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotMeta {
    pub snapshot_id: String,
    pub author: SnapshotAuthor,
    pub file_count: u32,
    pub total_bytes: u64,
    pub withheld_count: u32,
    pub withheld: Vec<WithheldFile>,
    pub created_at: String,
}

/// One file of a snapshot's manifest.
#[derive(Debug, Clone, PartialEq)]
pub struct ManifestFile {
    pub path: String,
    pub sha256: String,
    pub size: u64,
    pub exec_sensitive: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Manifest {
    pub meta: SnapshotMeta,
    pub files: Vec<ManifestFile>,
}

#[derive(Deserialize, Default)]
struct RawAuthor {
    #[serde(default)]
    user_id: String,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
struct RawFile {
    #[serde(default)]
    path: String,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    exec_sensitive: bool,
}

#[derive(Deserialize)]
struct RawSnapshot {
    #[serde(default)]
    snapshot_id: String,
    #[serde(default)]
    author: RawAuthor,
    #[serde(default)]
    file_count: u32,
    #[serde(default)]
    total_bytes: u64,
    #[serde(default)]
    withheld_count: u32,
    #[serde(default)]
    withheld: Vec<WithheldFile>,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    files: Vec<RawFile>,
}

const REASONS: [&str; 8] = ["sensitive", "secret", "local_path", "too_large", "binary", "limit", "ignored", "other"];

fn valid_sha(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Withheld entries from the server: project-relative paths and the known reasons only.
pub fn clean_withheld(list: Vec<WithheldFile>) -> Vec<WithheldFile> {
    list.into_iter()
        .take(MAX_WITHHELD)
        .filter_map(|w| {
            let path = normalize_rel_path(&w.path)?;
            let reason = if REASONS.contains(&w.reason.as_str()) { w.reason } else { "other".into() };
            Some(WithheldFile { path, reason })
        })
        .collect()
}

impl RawSnapshot {
    fn meta(&self) -> Option<SnapshotMeta> {
        if !valid_id(&self.snapshot_id, "snp_") || !valid_id(&self.author.user_id, "usr_") {
            return None;
        }
        let name = self.author.name.as_deref().map(|n| clean_text(n, MAX_NAME, false)).filter(|n| !n.is_empty());
        Some(SnapshotMeta {
            snapshot_id: self.snapshot_id.clone(),
            author: SnapshotAuthor { user_id: self.author.user_id.clone(), name },
            file_count: self.file_count.min(MAX_FILES as u32),
            total_bytes: self.total_bytes,
            withheld_count: self.withheld_count.min(MAX_WITHHELD as u32),
            withheld: clean_withheld(self.withheld.clone()),
            created_at: clean_text(&self.created_at, 40, false),
        })
    }
}

/// Which of these contents the server lacks.
pub async fn missing(client: &TeamClient, shas: &[String]) -> Result<Vec<String>, TeamError> {
    let mut out = Vec::new();
    for chunk in shas.chunks(MAX_FILES) {
        let data = client.ok_data("POST", "/snapshot-blobs/missing", Some(json!({ "sha256": chunk }))).await?;
        let list = data.get("missing").and_then(Value::as_array).ok_or(TeamError::InvalidResponse("snapshot"))?;
        out.extend(list.iter().filter_map(Value::as_str).filter(|s| valid_sha(s)).map(str::to_string));
    }
    Ok(out)
}

/// Uploads contents (`(sha256, text)`); the server hashes them itself.
pub async fn upload(client: &TeamClient, blobs: &[(String, String)]) -> Result<(), TeamError> {
    let body = json!({ "blobs": blobs.iter().map(|(sha, text)| json!({ "text": text, "sha256": sha })).collect::<Vec<_>>() });
    client.ok_data("POST", "/snapshot-blobs", Some(body)).await.map(|_| ())
}

/// Publishes the manifest (contents uploaded first).
pub async fn publish(client: &TeamClient, files: &[(String, String)], withheld: &[(String, String)]) -> Result<SnapshotMeta, TeamError> {
    let body = json!({
        "files": files.iter().map(|(path, sha)| json!({ "path": path, "sha256": sha })).collect::<Vec<_>>(),
        "withheld": withheld.iter().map(|(path, reason)| json!({ "path": path, "reason": reason })).collect::<Vec<_>>(),
    });
    let data = client.ok_data("POST", "/snapshots", Some(body)).await?;
    serde_json::from_value::<RawSnapshot>(data).ok().and_then(|r| r.meta()).ok_or(TeamError::InvalidResponse("snapshot"))
}

/// Each member's latest snapshot, newest first.
pub async fn latest(client: &TeamClient) -> Result<Vec<SnapshotMeta>, TeamError> {
    let data = client.ok_data("GET", "/snapshots?limit=100", None).await?;
    let Value::Array(items) = data else { return Err(TeamError::InvalidResponse("snapshot list")) };
    Ok(items.into_iter().take(100).filter_map(|v| serde_json::from_value::<RawSnapshot>(v).ok()).filter_map(|r| r.meta()).collect())
}

/// A snapshot's manifest. Unsafe or malformed entries are dropped (and never written).
pub async fn manifest(client: &TeamClient, snapshot_id: &str) -> Result<Manifest, TeamError> {
    if !valid_id(snapshot_id, "snp_") {
        return Err(TeamError::InvalidResponse("snapshot"));
    }
    let data = client.ok_data("GET", &format!("/snapshots/{snapshot_id}"), None).await?;
    let raw: RawSnapshot = serde_json::from_value(data).map_err(|_| TeamError::InvalidResponse("snapshot"))?;
    let meta = raw.meta().filter(|m| m.snapshot_id == snapshot_id).ok_or(TeamError::InvalidResponse("snapshot"))?;
    let mut seen = BTreeSet::new();
    let files = raw
        .files
        .into_iter()
        .take(MAX_FILES)
        .filter_map(|f| {
            let path = normalize_rel_path(&f.path)?;
            let sha = f.sha256.to_ascii_lowercase();
            (valid_sha(&sha) && seen.insert(path.to_lowercase())).then(|| ManifestFile {
                exec_sensitive: f.exec_sensitive || is_exec_sensitive(&path),
                path,
                sha256: sha,
                size: f.size,
            })
        })
        .collect();
    Ok(Manifest { meta, files })
}

/// Contents by sha256 (at most a few MiB per answer: the rest come back in `remaining`). Every
/// text is checked against its hash here: a mismatch is a broken answer, never written.
pub async fn contents(client: &TeamClient, snapshot_id: &str, shas: &[String]) -> Result<(Vec<(String, String)>, Vec<String>), TeamError> {
    let data = client.ok_data("POST", &format!("/snapshots/{snapshot_id}/contents"), Some(json!({ "sha256": shas }))).await?;
    let list = data.get("contents").and_then(Value::as_array).ok_or(TeamError::InvalidResponse("snapshot contents"))?;
    let mut out = Vec::new();
    for item in list {
        let (Some(sha), Some(text)) = (item.get("sha256").and_then(Value::as_str), item.get("text").and_then(Value::as_str)) else {
            return Err(TeamError::InvalidResponse("snapshot contents"));
        };
        if !shas.iter().any(|s| s == sha) || sha256_hex(text) != sha {
            return Err(TeamError::InvalidResponse("snapshot contents"));
        }
        out.push((sha.to_string(), text.to_string()));
    }
    let remaining = data.get("remaining").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).filter(|s| shas.iter().any(|w| w == s)).map(str::to_string).collect()).unwrap_or_default();
    Ok((out, remaining))
}

// ------------------------------------------------------------------ publish and fetch

/// Progress of a long publish or import: `(phase, done, total)`; phases are `scanning`,
/// `uploading`, `publishing`, `downloading`, `writing`.
pub type Progress = Arc<dyn Fn(&'static str, usize, usize) + Send + Sync>;

pub fn no_progress() -> Progress {
    Arc::new(|_, _, _| {})
}

/// Upload requests stay well under the API's 3 MiB body limit (JSON escaping included).
pub const UPLOAD_CHUNK_BYTES: usize = 2 * 1024 * 1024;
/// Contents asked for per request (the server answers at most 4 MiB and lists the rest).
pub const FETCH_HASHES: usize = 500;

#[derive(Debug, Clone)]
pub struct Published {
    pub meta: SnapshotMeta,
    /// Contents uploaded now; the others the server already had.
    pub uploaded: usize,
    pub unchanged: usize,
}

/// Shares the folder at `root`: walk, upload what the server lacks (in chunks), publish.
/// A content the server refuses on its own (its secret rules can differ) is withheld, not fatal.
pub async fn publish_folder(client: &TeamClient, root: PathBuf, progress: Progress) -> Result<Published, TeamError> {
    progress("scanning", 0, 0);
    let walked = tokio::task::spawn_blocking(move || walk(&root)).await.map_err(|e| TeamError::Unavailable(e.to_string()))?;
    let mut withheld: Vec<(String, String)> = walked.withheld.iter().map(|(p, r)| (p.clone(), r.to_string())).collect();
    let mut texts: BTreeMap<String, String> = BTreeMap::new();
    for f in &walked.files {
        texts.entry(f.sha256.clone()).or_insert_with(|| f.text.clone());
    }
    let shas: Vec<String> = texts.keys().cloned().collect();
    let need: BTreeSet<String> = missing(client, &shas).await?.into_iter().collect();
    let todo: Vec<(String, String)> = texts.iter().filter(|(s, _)| need.contains(*s)).map(|(s, t)| (s.clone(), t.clone())).collect();
    let total = todo.len();
    let mut refused: BTreeSet<String> = BTreeSet::new();
    let mut done = 0;
    progress("uploading", 0, total);
    let mut chunk: Vec<(String, String)> = Vec::new();
    let mut chunk_bytes = 0;
    let mut chunks: Vec<Vec<(String, String)>> = Vec::new();
    for (sha, text) in todo {
        let size = serde_json::to_string(&text).map(|s| s.len()).unwrap_or(usize::MAX).saturating_add(100);
        if size > MAX_BODY_BYTES {
            refused.insert(sha);
            continue;
        }
        if !chunk.is_empty() && chunk_bytes + size > UPLOAD_CHUNK_BYTES {
            chunks.push(std::mem::take(&mut chunk));
            chunk_bytes = 0;
        }
        chunk_bytes += size;
        chunk.push((sha, text));
    }
    if !chunk.is_empty() {
        chunks.push(chunk);
    }
    for chunk in chunks {
        match upload(client, &chunk).await {
            Ok(()) => {}
            // One content refused (a secret the server's rules catch, ...): try them one by one.
            Err(TeamError::Rejected { status: 400, .. }) => {
                for one in &chunk {
                    match upload(client, std::slice::from_ref(one)).await {
                        Ok(()) => {}
                        Err(TeamError::Rejected { status: 400, .. }) => {
                            refused.insert(one.0.clone());
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
            Err(e) => return Err(e),
        }
        done += chunk.len();
        progress("uploading", done, total);
    }
    let mut files: Vec<(String, String)> = Vec::new();
    for f in &walked.files {
        if refused.contains(&f.sha256) {
            withheld.push((f.path.clone(), if f.size > MAX_TEXT_BYTES { "too_large" } else { "secret" }.into()));
        } else {
            files.push((f.path.clone(), f.sha256.clone()));
        }
    }
    withheld.truncate(MAX_WITHHELD);
    progress("publishing", 0, 0);
    let meta = publish(client, &files, &withheld).await?;
    Ok(Published { meta, uploaded: total - refused.len().min(total), unchanged: shas.len() - total })
}

/// Downloads a snapshot: its manifest and every content (sha256 → text, each verified).
pub async fn fetch(client: &TeamClient, snapshot_id: &str, progress: Progress) -> Result<(Manifest, BTreeMap<String, String>), TeamError> {
    let manifest = manifest(client, snapshot_id).await?;
    let mut wanted: Vec<String> = manifest.files.iter().map(|f| f.sha256.clone()).collect::<BTreeSet<_>>().into_iter().collect();
    let total = wanted.len();
    let mut texts = BTreeMap::new();
    let mut total_bytes = 0usize;
    progress("downloading", 0, total);
    while !wanted.is_empty() {
        let ask: Vec<String> = wanted.iter().take(FETCH_HASHES).cloned().collect();
        let (got, remaining) = contents(client, snapshot_id, &ask).await?;
        if got.is_empty() {
            return Err(TeamError::InvalidResponse("snapshot contents"));
        }
        for (sha, text) in got {
            total_bytes += text.len();
            if total_bytes > MAX_TOTAL_BYTES + MAX_TEXT_BYTES {
                return Err(TeamError::InvalidResponse("snapshot size"));
            }
            texts.insert(sha, text);
        }
        let asked: BTreeSet<&String> = ask.iter().collect();
        let left: BTreeSet<String> = remaining.into_iter().collect();
        wanted.retain(|s| !asked.contains(s) || left.contains(s));
        wanted.retain(|s| !texts.contains_key(s));
        progress("downloading", texts.len(), total);
    }
    Ok((manifest, texts))
}

// ------------------------------------------------------------------ importing (apply.rs rules)

/// A request's ceiling for one content (the API body limit, less the JSON around it).
pub const MAX_BODY_BYTES: usize = 3 * 1024 * 1024 - 64 * 1024;

/// The snapshot as a changeset for `apply.rs`: each file "from the synced base to their
/// version", so the same rules decide (already / applied / merged / conflict / delete):
/// - a file this folder synced before (`base`) is a modify from that base: unchanged here →
///   their version; changed on both sides → a three-way merge, or a conflict;
/// - a file never synced: absent here → a create (their exact bytes); an empty file here → a
///   modify from empty; anything else → a create that conflicts (their copy kept aside);
/// - a file synced before that their snapshot no longer has (and does not withhold) → a delete,
///   applied only where it is unchanged since the sync.
pub fn to_changeset(root: &Path, manifest: &Manifest, texts: &BTreeMap<String, String>, base: &SyncBase) -> IncomingChangeset {
    let mut files = Vec::new();
    let mut listed = BTreeSet::new();
    for f in &manifest.files {
        listed.insert(f.path.to_lowercase());
        let after = texts.get(&f.sha256).cloned();
        let base_text = base.text(&f.path);
        let empty_here = base_text.is_none() && matches!(read_local(root, &f.path), Local::Text(ref t) if t.is_empty());
        let (op, base_text) = match base_text {
            Some(b) => ("modify", Some(b)),
            None if empty_here => ("modify", Some(String::new())),
            None => ("create", None),
        };
        let problem = if after.is_none() {
            Some("malformed")
        } else if after.as_ref().is_some_and(|t| t.len() > MAX_TEXT_BYTES) {
            Some("too_large")
        } else {
            None
        };
        files.push(IncomingFile {
            path: f.path.clone(),
            op: op.into(),
            base_sha256: base_text.as_deref().map(sha256_hex),
            after_sha256: after.as_ref().map(|_| f.sha256.clone()),
            base_text,
            after_text: after,
            size: f.size,
            exec_sensitive: f.exec_sensitive || is_exec_sensitive(&f.path),
            problem,
        });
    }
    let withheld: BTreeSet<String> = manifest.meta.withheld.iter().map(|w| w.path.to_lowercase()).collect();
    for path in base.files.keys() {
        let lower = path.to_lowercase();
        // A withheld file (or one under a withheld folder) is still theirs: never deleted here.
        let under_withheld = withheld.iter().any(|w| lower == *w || lower.starts_with(&format!("{w}/")));
        if listed.contains(&lower) || under_withheld {
            continue;
        }
        let Some(base_text) = base.text(path) else { continue };
        files.push(IncomingFile {
            path: path.clone(),
            op: "delete".into(),
            base_sha256: Some(sha256_hex(&base_text)),
            after_sha256: None,
            size: base_text.len() as u64,
            base_text: Some(base_text),
            after_text: None,
            exec_sensitive: is_exec_sensitive(path),
            problem: None,
        });
    }
    IncomingChangeset {
        changeset_id: manifest.meta.snapshot_id.clone(),
        run_id: String::new(),
        task_id: String::new(),
        work_task_id: None,
        kind: "snapshot".into(),
        agent: None,
        files,
        withheld: manifest.meta.withheld.clone(),
        created_at: manifest.meta.created_at.clone(),
    }
}

/// What an import did, in counts (and the paths a person or a model needs).
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    pub applied: u32,
    pub merged: u32,
    pub already: u32,
    pub deleted: u32,
    pub conflicts: Vec<String>,
    pub refused: Vec<FileReason>,
    pub needs_confirmation: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FileReason {
    pub path: String,
    pub reason: String,
}

pub fn summarize(results: &[FileResult], needs_confirmation: &[String]) -> ImportSummary {
    let mut s = ImportSummary { needs_confirmation: needs_confirmation.to_vec(), ..Default::default() };
    for r in results {
        match (r.outcome, r.op.as_str()) {
            ("applied", "delete") => s.deleted += 1,
            ("applied", _) => s.applied += 1,
            ("merged", _) => s.merged += 1,
            ("already", _) => s.already += 1,
            ("conflict", _) => s.conflicts.push(r.path.clone()),
            (_, _) if r.reason == Some("not_approved") && r.exec_sensitive => s.needs_confirmation.push(r.path.clone()),
            _ => s.refused.push(FileReason { path: r.path.clone(), reason: r.reason.unwrap_or("refused").into() }),
        }
    }
    s
}

impl ImportSummary {
    /// "12 files added, 1 merged, 3 already here, 1 conflict (your version kept), 2 files that can run code wait for approval".
    pub fn sentence(&self) -> String {
        let plural = |n: usize, one: &str, many: &str| if n == 1 { format!("1 {one}") } else { format!("{n} {many}") };
        let mut parts = Vec::new();
        if self.applied > 0 {
            parts.push(format!("{} added or updated", plural(self.applied as usize, "file", "files")));
        }
        if self.merged > 0 {
            parts.push(format!("{} merged with your edits", self.merged));
        }
        if self.deleted > 0 {
            parts.push(format!("{} removed (deleted by them, unchanged here)", self.deleted));
        }
        if self.already > 0 {
            parts.push(format!("{} already here", self.already));
        }
        if !self.conflicts.is_empty() {
            parts.push(format!("{} (your version kept)", plural(self.conflicts.len(), "conflict", "conflicts")));
        }
        if !self.needs_confirmation.is_empty() {
            parts.push(format!("{} that can run code waiting for approval", plural(self.needs_confirmation.len(), "file", "files")));
        }
        if !self.refused.is_empty() {
            parts.push(format!("{} not written", plural(self.refused.len(), "file", "files")));
        }
        if parts.is_empty() { "Nothing to copy: the snapshot has no files.".into() } else { parts.join(", ") }
    }
}

// ------------------------------------------------------------------ the synced base

/// What this folder last synced from one teammate (per workspace and author): their version of
/// each file as of that sync, so the next sync can merge three ways and delete what they
/// deleted. Kept outside every workspace (`<data>/team-sync/...`), contents by sha256.
#[derive(Debug, Clone, Default)]
pub struct SyncBase {
    dir: PathBuf,
    pub workspace_id: String,
    pub author_user_id: String,
    /// Snapshots synced into this folder, oldest first (the last is the current base).
    pub snapshots: Vec<String>,
    /// path → sha256 of their version as of the last sync.
    pub files: BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct BaseFile {
    workspace_id: String,
    author_user_id: String,
    #[serde(default)]
    snapshots: Vec<String>,
    #[serde(default)]
    files: BTreeMap<String, String>,
}

fn project_sync_dir(data_dir: &Path, project_id: &str) -> Option<PathBuf> {
    valid_id(project_id, "proj_").then(|| data_dir.join("team-sync").join(project_id))
}

impl SyncBase {
    /// The base of `workspace_id` for `author_user_id`'s snapshots (empty when never synced).
    pub fn load(data_dir: &Path, project_id: &str, workspace_id: &str, author_user_id: &str) -> SyncBase {
        let Some(project_dir) = project_sync_dir(data_dir, project_id) else { return SyncBase::default() };
        let key = sha256_hex(&format!("{workspace_id}\n{author_user_id}"));
        let dir = project_dir.join(&key[..32]);
        let stored: BaseFile = std::fs::read_to_string(dir.join("base.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        let files = stored.files.into_iter().filter(|(p, s)| normalize_rel_path(p).as_deref() == Some(p.as_str()) && valid_sha(s)).collect();
        SyncBase { dir, workspace_id: workspace_id.into(), author_user_id: author_user_id.into(), snapshots: stored.snapshots, files }
    }

    /// The base of the folder's import of `snapshot_id` (take theirs / keep mine update it).
    pub fn find(data_dir: &Path, project_id: &str, workspace_id: &str, snapshot_id: &str) -> Option<SyncBase> {
        let project_dir = project_sync_dir(data_dir, project_id)?;
        for entry in std::fs::read_dir(project_dir).ok()?.flatten() {
            let Ok(text) = std::fs::read_to_string(entry.path().join("base.json")) else { continue };
            let Ok(stored) = serde_json::from_str::<BaseFile>(&text) else { continue };
            if stored.workspace_id == workspace_id && stored.snapshots.iter().any(|s| s == snapshot_id) {
                return Some(SyncBase::load(data_dir, project_id, workspace_id, &stored.author_user_id));
            }
        }
        None
    }

    pub fn last_snapshot(&self) -> Option<&str> {
        self.snapshots.last().map(String::as_str)
    }

    /// Their version of `path` as of the last sync (verified against its hash).
    pub fn text(&self, path: &str) -> Option<String> {
        let sha = self.files.get(path)?;
        let text = std::fs::read_to_string(self.dir.join("blobs").join(sha)).ok()?;
        (sha256_hex(&text) == *sha).then_some(text)
    }

    /// Records `text` as their version of `path` (a file now equal to theirs here).
    pub fn set(&mut self, path: &str, text: &str) {
        let sha = sha256_hex(text);
        let blobs = self.dir.join("blobs");
        if std::fs::create_dir_all(&blobs).is_ok() && !blobs.join(&sha).exists() {
            let _ = std::fs::write(blobs.join(&sha), text.as_bytes());
        }
        self.files.insert(path.to_string(), sha);
    }

    /// After an import of `cs`: files now equal to theirs (applied, merged, already) take
    /// their version as the base; deletes that happened leave it; everything else (conflicts,
    /// files waiting for approval, refusals) keeps the previous base, so a later sync decides again.
    pub fn record_import(&mut self, cs: &IncomingChangeset, results: &[FileResult]) {
        for r in results {
            let Some(f) = cs.files.iter().find(|f| f.path == r.path) else { continue };
            match (f.op.as_str(), r.outcome) {
                ("delete", "applied" | "already") => {
                    self.files.remove(&f.path);
                }
                (_, "applied" | "merged" | "already") => {
                    if let Some(text) = &f.after_text {
                        self.set(&f.path, text);
                    }
                }
                _ => {}
            }
        }
        if !self.snapshots.iter().any(|s| *s == cs.changeset_id) {
            self.snapshots.push(cs.changeset_id.clone());
        }
        let keep = self.snapshots.len().saturating_sub(20);
        self.snapshots.drain(..keep);
    }

    /// Writes the base (atomically) and drops contents it no longer references.
    pub fn save(&self) -> std::io::Result<()> {
        if self.dir.as_os_str().is_empty() {
            return Ok(());
        }
        std::fs::create_dir_all(&self.dir)?;
        let stored = BaseFile { workspace_id: self.workspace_id.clone(), author_user_id: self.author_user_id.clone(), snapshots: self.snapshots.clone(), files: self.files.clone() };
        let tmp = self.dir.join("base.json.tmp");
        std::fs::write(&tmp, serde_json::to_vec(&stored).unwrap_or_default())?;
        std::fs::rename(&tmp, self.dir.join("base.json"))?;
        let used: BTreeSet<&String> = self.files.values().collect();
        if let Ok(entries) = std::fs::read_dir(self.dir.join("blobs")) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if !used.contains(&name) {
                    let _ = std::fs::remove_file(e.path());
                }
            }
        }
        Ok(())
    }
}

/// Whose project files to import: `member` (a first name, a full name or a user id) among the
/// teammates' latest snapshots, or the only one there is. The error tells the model what to do.
pub fn choose(snapshots: &[SnapshotMeta], member: Option<&str>) -> Result<SnapshotMeta, String> {
    if snapshots.is_empty() {
        return Err("No teammate has shared their project files yet. Ask them to click \"Share my project files\" in the Team view, then try again.".into());
    }
    let names = |list: &[&SnapshotMeta]| list.iter().map(|s| s.author.name.clone().unwrap_or_else(|| "a teammate".into())).collect::<Vec<_>>().join(", ");
    let all: Vec<&SnapshotMeta> = snapshots.iter().collect();
    let Some(member) = member.map(|m| clean_text(m, MAX_NAME, false).to_lowercase()).filter(|m| !m.is_empty()) else {
        return match all.as_slice() {
            [one] => Ok((*one).clone()),
            _ => Err(format!("Several teammates shared their project files ({}). Call sync_project_from_teammate again with member set to one of them.", names(&all))),
        };
    };
    let matches = |s: &SnapshotMeta| {
        let name = s.author.name.as_deref().unwrap_or("").to_lowercase();
        s.author.user_id.to_lowercase() == member || name == member || name.split_whitespace().next() == Some(member.as_str())
    };
    let hits: Vec<&SnapshotMeta> = snapshots.iter().filter(|s| matches(s)).collect();
    match hits.as_slice() {
        [one] => Ok((*one).clone()),
        [] => Err(format!("\"{member}\" has not shared their project files. Teammates who did: {}.", names(&all))),
        _ => Err(format!("More than one teammate matches \"{member}\" ({}). Use their full name.", names(&hits))),
    }
}

/// Shareable files in `root` (stops counting at `cap`): how empty the folder is.
pub fn count_files(root: &Path, cap: usize) -> usize {
    let mut builder = ignore::WalkBuilder::new(root);
    builder.hidden(false).parents(false).git_ignore(true).require_git(false).follow_links(false);
    builder.filter_entry(|e| e.depth() == 0 || !(e.file_type().is_some_and(|t| t.is_dir()) && is_ignored_dir(&e.file_name().to_string_lossy())));
    builder.build().flatten().filter(|e| e.file_type().is_some_and(|t| t.is_file())).take(cap).count()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(std::path::PathBuf);
    impl Tmp {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tmp() -> Tmp {
        let dir = std::env::temp_dir().join(format!("conflux-snapshot-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        Tmp(dir)
    }
    fn write(root: &Path, rel: &str, text: &[u8]) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    fn reasons(w: &Walked) -> BTreeMap<String, &'static str> {
        w.withheld.iter().cloned().collect()
    }

    #[test]
    fn walk_shares_sources_exactly_and_withholds_with_reasons() {
        let d = tmp();
        let r = d.path();
        write(r, "src/index.ts", b"export const a = 1;\r\n// CRLF\r\n");
        write(r, "package.json", b"{ \"name\": \"shop\" }\n");
        write(r, ".env", b"TOKEN=x\n");
        write(r, "config/.env.local", b"A=1\n");
        write(r, "keys/server.pem", b"pem\n");
        write(r, "assets/logo.png", b"\x89PNG\x00\x01");
        write(r, "big.txt", &vec![b'a'; 600 * 1024]);
        write(r, "node_modules/react/index.js", b"module.exports = 1;\n");
        write(r, "dist/app.js", b"bundle\n");
        write(r, ".git/config", b"[core]\n");
        write(r, ".conflux/state.json", b"{}\n");
        write(r, "target/debug/x", b"x\n");
        write(r, "logs/app.log", b"log\n");
        write(r, ".gitignore", b"logs/\n");
        let aws = format!("const k = \"AKIA{}\";\n", "A".repeat(16));
        write(r, "src/aws.ts", aws.as_bytes());
        let local = format!("const root = \"{}\";\n", r.to_string_lossy().replace('\\', "/"));
        write(r, "src/local.ts", local.as_bytes());

        let w = walk(r);
        let paths: Vec<&str> = w.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, vec![".gitignore", "package.json", "src/index.ts"]);
        let index = w.files.iter().find(|f| f.path == "src/index.ts").unwrap();
        assert_eq!(index.text.as_bytes(), b"export const a = 1;\r\n// CRLF\r\n");
        assert_eq!(index.sha256, sha256_hex("export const a = 1;\r\n// CRLF\r\n"));
        assert!(w.files.iter().find(|f| f.path == "package.json").unwrap().exec_sensitive);
        assert!(!index.exec_sensitive);
        let why = reasons(&w);
        assert_eq!(why.get(".env"), Some(&"sensitive"));
        assert_eq!(why.get("config/.env.local"), Some(&"sensitive"));
        assert_eq!(why.get("keys/server.pem"), Some(&"sensitive"));
        assert_eq!(why.get("assets/logo.png"), Some(&"binary"));
        assert_eq!(why.get("big.txt"), Some(&"too_large"));
        assert_eq!(why.get("src/aws.ts"), Some(&"secret"));
        assert_eq!(why.get("src/local.ts"), Some(&"local_path"));
        for dir in ["node_modules", "dist", ".git", ".conflux", "target"] {
            assert_eq!(why.get(dir), Some(&"ignored"), "{dir}");
        }
        // .gitignore'd files are skipped without a listing.
        assert!(!why.contains_key("logs/app.log"));
        assert_eq!(w.total_bytes, w.files.iter().map(|f| f.size).sum::<usize>());
    }

    #[cfg(windows)]
    #[test]
    fn walk_never_follows_links_out_of_the_root() {
        let outside = tmp();
        write(outside.path(), "secret.ts", b"outside\n");
        let d = tmp();
        write(d.path(), "a.ts", b"a\n");
        // A directory junction (no privilege needed on Windows).
        let link = d.path().join("linked");
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J", &link.to_string_lossy(), &outside.path().to_string_lossy()])
            .output()
            .unwrap();
        if !status.status.success() {
            return;
        }
        let w = walk(d.path());
        assert!(w.files.iter().all(|f| !f.path.starts_with("linked")), "{:?}", w.files);
    }

    #[cfg(unix)]
    #[test]
    fn walk_never_follows_links_out_of_the_root() {
        let outside = tmp();
        write(outside.path(), "secret.ts", b"outside\n");
        let d = tmp();
        write(d.path(), "a.ts", b"a\n");
        std::os::unix::fs::symlink(outside.path(), d.path().join("linked")).unwrap();
        let w = walk(d.path());
        assert!(w.files.iter().all(|f| !f.path.starts_with("linked")));
    }


    // ------------------------------------------------------------------ importing

    use super::super::apply;
    use crate::domains::auth::testing::{ApiCall, FakeApi};
    use parking_lot::Mutex;

    const PROJECT: &str = "proj_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const BOB: &str = "usr_01ARZ3NDEKTSV4RRFFQ69G5BBB";

    fn meta(id: &str, withheld: Vec<WithheldFile>) -> SnapshotMeta {
        SnapshotMeta {
            snapshot_id: id.into(),
            author: SnapshotAuthor { user_id: BOB.into(), name: Some("Bob Builder".into()) },
            file_count: 0,
            total_bytes: 0,
            withheld_count: withheld.len() as u32,
            withheld,
            created_at: "2026-12-04T00:00:00.000Z".into(),
        }
    }

    /// A manifest and its contents from `(path, text)` pairs.
    fn snapshot(id: &str, files: &[(&str, &str)], withheld: Vec<WithheldFile>) -> (Manifest, BTreeMap<String, String>) {
        let mut texts = BTreeMap::new();
        let files = files
            .iter()
            .map(|(p, t)| {
                texts.insert(sha256_hex(t), t.to_string());
                ManifestFile { path: p.to_string(), sha256: sha256_hex(t), size: t.len() as u64, exec_sensitive: is_exec_sensitive(p) }
            })
            .collect();
        (Manifest { meta: meta(id, withheld), files }, texts)
    }

    /// Imports into `root` with `base`; files that can run code are confirmed. Returns the results.
    fn import(root: &Path, data: &Path, id: &str, files: &[(&str, &str)], withheld: Vec<WithheldFile>) -> (Vec<apply::FileResult>, IncomingChangeset) {
        let (m, texts) = snapshot(id, files, withheld);
        let mut base = SyncBase::load(data, PROJECT, "ws1", BOB);
        let cs = to_changeset(root, &m, &texts, &base);
        let plans = apply::plan_all(root, &cs);
        let results = apply::execute(root, &apply::incoming_dir(data, PROJECT, id), plans);
        base.record_import(&cs, &results);
        base.save().unwrap();
        (results, cs)
    }

    fn outcome(results: &[apply::FileResult], path: &str) -> (&'static str, Option<&'static str>) {
        let r = results.iter().find(|r| r.path == path).unwrap_or_else(|| panic!("{path} not in {results:?}"));
        (r.outcome, r.reason)
    }

    const SNP1: &str = "snp_01ARZ3NDEKTSV4RRFFQ69G5001";
    const SNP2: &str = "snp_01ARZ3NDEKTSV4RRFFQ69G5002";

    #[test]
    fn an_empty_folder_gets_every_file_byte_equal_including_crlf() {
        let d = tmp();
        let data = tmp();
        write(d.path(), "README.md", b"");
        let files = [("src/index.ts", "export const a = 1;\r\n// CRLF\r\n"), ("src/util.ts", "export const b = 2;\n"), ("README.md", "# Shop\n"), ("package.json", "{ \"name\": \"shop\" }\n")];
        let (results, cs) = import(d.path(), data.path(), SNP1, &files, vec![WithheldFile { path: ".env".into(), reason: "sensitive".into() }]);
        for (path, text) in files {
            assert_eq!(outcome(&results, path).0, "applied", "{path}");
            assert_eq!(std::fs::read(d.path().join(path)).unwrap(), text.as_bytes(), "{path} is byte-equal");
        }
        // An empty file here is filled (a modify from empty), never a conflict.
        assert_eq!(cs.files.iter().find(|f| f.path == "README.md").unwrap().op, "modify");
        assert!(cs.files.iter().find(|f| f.path == "package.json").unwrap().exec_sensitive);
        assert!(!d.path().join(".env").exists());
        // The base now has their versions.
        let base = SyncBase::load(data.path(), PROJECT, "ws1", BOB);
        assert_eq!(base.last_snapshot(), Some(SNP1));
        assert_eq!(base.text("src/index.ts").as_deref(), Some("export const a = 1;\r\n// CRLF\r\n"));
    }

    #[test]
    fn hostile_entries_are_refused() {
        let d = tmp();
        let data = tmp();
        let (results, _) = import(d.path(), data.path(), SNP1, &[(".env", "A=1\n"), (".git/config", "[core]\n"), ("a/CON", "x\n"), ("ok.ts", "ok\n")], vec![]);
        assert_eq!(outcome(&results, ".env"), ("refused", Some("sensitive")));
        assert_eq!(outcome(&results, ".git/config"), ("refused", Some("unsafe_path")));
        assert_eq!(outcome(&results, "a/CON"), ("refused", Some("unsafe_path")));
        assert_eq!(outcome(&results, "ok.ts").0, "applied");
        assert!(!d.path().join(".env").exists() && !d.path().join(".git").exists());
    }

    #[test]
    fn local_work_is_never_overwritten_without_a_base() {
        let d = tmp();
        let data = tmp();
        write(d.path(), "mine.ts", b"my own\n");
        write(d.path(), "same.ts", b"same\n");
        let (results, _) = import(d.path(), data.path(), SNP1, &[("mine.ts", "theirs\n"), ("same.ts", "same\n")], vec![]);
        assert_eq!(outcome(&results, "mine.ts"), ("conflict", Some("exists")));
        assert_eq!(std::fs::read_to_string(d.path().join("mine.ts")).unwrap(), "my own\n");
        // Their copy is kept aside for Compare / Take theirs.
        assert_eq!(apply::read_incoming(&apply::incoming_dir(data.path(), PROJECT, SNP1), "mine.ts").as_deref(), Some("theirs\n"));
        assert_eq!(outcome(&results, "same.ts").0, "already");
    }

    #[test]
    fn a_later_sync_merges_three_ways_and_deletes_only_unchanged_files() {
        let d = tmp();
        let data = tmp();
        let v1 = [
            ("keep.ts", "a\nb\nc\n"),
            ("both.ts", "1\n2\n3\n4\n5\n"),
            ("clash.ts", "x\n"),
            ("gone.ts", "old\n"),
            ("gone-edited.ts", "old\n"),
            ("secret-later.ts", "s\n"),
        ];
        import(d.path(), data.path(), SNP1, &v1, vec![]);
        // Local edits after the first sync.
        write(d.path(), "both.ts", b"1 mine\n2\n3\n4\n5\n");
        write(d.path(), "clash.ts", b"x mine\n");
        write(d.path(), "gone-edited.ts", b"edited here\n");
        let v2 = [("keep.ts", "a\nb\nc\nd\n"), ("both.ts", "1\n2\n3\n4\n5 theirs\n"), ("clash.ts", "x theirs\n"), ("new.ts", "new\n")];
        let withheld = vec![WithheldFile { path: "secret-later.ts".into(), reason: "secret".into() }];
        let (results, _) = import(d.path(), data.path(), SNP2, &v2, withheld);
        assert_eq!(outcome(&results, "keep.ts").0, "applied");
        assert_eq!(std::fs::read_to_string(d.path().join("keep.ts")).unwrap(), "a\nb\nc\nd\n");
        assert_eq!(outcome(&results, "both.ts").0, "merged");
        assert_eq!(std::fs::read_to_string(d.path().join("both.ts")).unwrap(), "1 mine\n2\n3\n4\n5 theirs\n");
        assert_eq!(outcome(&results, "clash.ts"), ("conflict", Some("overlap")));
        assert_eq!(std::fs::read_to_string(d.path().join("clash.ts")).unwrap(), "x mine\n");
        assert_eq!(outcome(&results, "gone.ts").0, "applied");
        assert!(!d.path().join("gone.ts").exists(), "deleted by them, unchanged here");
        assert_eq!(outcome(&results, "gone-edited.ts"), ("conflict", Some("modified_here")));
        assert!(d.path().join("gone-edited.ts").exists());
        // Withheld by them now (a secret): still theirs, never deleted here.
        assert!(results.iter().all(|r| r.path != "secret-later.ts"));
        assert!(d.path().join("secret-later.ts").exists());
        assert_eq!(outcome(&results, "new.ts").0, "applied");
        let base = SyncBase::load(data.path(), PROJECT, "ws1", BOB);
        assert_eq!(base.snapshots, vec![SNP1.to_string(), SNP2.to_string()]);
        assert!(!base.files.contains_key("gone.ts"));
        // A conflict keeps the previous base, so the next sync can still merge.
        assert_eq!(base.text("clash.ts").as_deref(), Some("x\n"));
        assert_eq!(SyncBase::find(data.path(), PROJECT, "ws1", SNP1).map(|b| b.author_user_id), Some(BOB.to_string()));
    }

    #[test]
    fn the_summary_counts_and_words_the_outcomes() {
        let r = |path: &str, outcome: &'static str, reason: Option<&'static str>, op: &str, exec: bool| apply::FileResult {
            path: path.into(),
            outcome,
            reason,
            op: op.into(),
            exec_sensitive: exec,
            incoming: None,
        };
        let s = summarize(
            &[
                r("a.ts", "applied", None, "create", false),
                r("b.ts", "applied", None, "create", false),
                r("c.ts", "merged", None, "modify", false),
                r("d.ts", "already", None, "create", false),
                r("e.ts", "conflict", Some("exists"), "create", false),
                r("f.ts", "applied", None, "delete", false),
                r("package.json", "refused", Some("not_approved"), "create", true),
                r("g.ts", "refused", Some("policy"), "create", false),
            ],
            &[],
        );
        assert_eq!((s.applied, s.merged, s.already, s.deleted), (2, 1, 1, 1));
        assert_eq!(s.conflicts, vec!["e.ts"]);
        assert_eq!(s.needs_confirmation, vec!["package.json"]);
        assert_eq!(s.refused, vec![FileReason { path: "g.ts".into(), reason: "policy".into() }]);
        assert_eq!(
            s.sentence(),
            "2 files added or updated, 1 merged with your edits, 1 removed (deleted by them, unchanged here), 1 already here, 1 conflict (your version kept), 1 file that can run code waiting for approval, 1 file not written"
        );
    }

    #[test]
    fn the_teammate_is_chosen_by_name_or_must_be_named() {
        let snap = |id: &str, user: &str, name: &str| SnapshotMeta {
            snapshot_id: id.into(),
            author: SnapshotAuthor { user_id: user.into(), name: Some(name.into()) },
            ..meta(id, vec![])
        };
        let bob = snap(SNP1, BOB, "Bob Builder");
        let carol = snap(SNP2, "usr_01ARZ3NDEKTSV4RRFFQ69G5CCC", "Carol Ng");
        assert!(choose(&[], None).unwrap_err().contains("No teammate has shared"));
        assert_eq!(choose(std::slice::from_ref(&bob), None).unwrap().snapshot_id, SNP1);
        assert!(choose(&[bob.clone(), carol.clone()], None).unwrap_err().contains("Bob Builder, Carol Ng"));
        assert_eq!(choose(&[bob.clone(), carol.clone()], Some("carol")).unwrap().snapshot_id, SNP2);
        assert_eq!(choose(&[bob.clone(), carol.clone()], Some(" Bob Builder ")).unwrap().snapshot_id, SNP1);
        assert_eq!(choose(&[bob.clone(), carol.clone()], Some(BOB)).unwrap().snapshot_id, SNP1);
        assert!(choose(&[bob, carol], Some("dave")).unwrap_err().contains("has not shared"));
        assert_eq!(SnapshotAuthor { user_id: BOB.into(), name: None }.first_name(), "A teammate");
    }

    // ------------------------------------------------------------------ against a fake server

    #[derive(Default)]
    struct FakeServer {
        blobs: BTreeMap<String, String>,
        snapshots: Vec<Value>,
        uploads: usize,
        /// Answer contents with a different text (a broken or hostile server).
        tamper: bool,
    }

    fn fake_server() -> (Arc<FakeApi>, Arc<Mutex<FakeServer>>) {
        let state: Arc<Mutex<FakeServer>> = Arc::default();
        let s = state.clone();
        let api = FakeApi::new(Arc::new(move |call: &ApiCall| {
            let mut st = s.lock();
            let route = call.route.strip_prefix(&format!("/projects/{PROJECT}")).unwrap_or("").to_string();
            let body = call.body.clone().unwrap_or(Value::Null);
            match (call.method.as_str(), route.as_str()) {
                ("POST", "/snapshot-blobs/missing") => {
                    let missing: Vec<&str> = body["sha256"].as_array().unwrap().iter().filter_map(Value::as_str).filter(|s| !st.blobs.contains_key(*s)).collect();
                    Ok((200, json!({ "missing": missing })))
                }
                ("POST", "/snapshot-blobs") => {
                    st.uploads += 1;
                    let raw = serde_json::to_string(&body).unwrap();
                    assert!(raw.len() < 3 * 1024 * 1024, "each upload stays under the body limit");
                    for b in body["blobs"].as_array().unwrap() {
                        let text = b["text"].as_str().unwrap().to_string();
                        if text.contains("SERVER_REFUSES") {
                            return Ok((400, json!({ "message": "The file contains a credential; withhold it." })));
                        }
                        st.blobs.insert(sha256_hex(&text), text);
                    }
                    Ok((201, json!({ "stored": [] })))
                }
                ("POST", "/snapshots") => {
                    let id = format!("snp_01ARZ3NDEKTSV4RRFFQ69G5{:03}", st.snapshots.len() + 1);
                    let files: Vec<Value> = body["files"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|f| {
                            let path = f["path"].as_str().unwrap();
                            json!({ "path": path, "sha256": f["sha256"], "size": st.blobs[f["sha256"].as_str().unwrap()].len(), "exec_sensitive": is_exec_sensitive(path) })
                        })
                        .collect();
                    let snap = json!({ "snapshot_id": id, "author": { "user_id": BOB, "name": "Bob Builder" }, "file_count": files.len(), "total_bytes": 0, "withheld_count": body["withheld"].as_array().unwrap().len(), "withheld": body["withheld"], "created_at": "2026-12-04T00:00:00.000Z", "files": files });
                    st.snapshots.push(snap.clone());
                    Ok((201, snap))
                }
                ("GET", r) if r.starts_with("/snapshots?") => Ok((200, json!(st.snapshots.iter().rev().take(1).collect::<Vec<_>>()))),
                ("GET", r) if r.starts_with("/snapshots/") => {
                    let id = &r["/snapshots/".len()..];
                    Ok(st.snapshots.iter().find(|s| s["snapshot_id"] == id).map(|s| (200, s.clone())).unwrap_or((404, json!({ "message": "not found" }))))
                }
                ("POST", r) if r.ends_with("/contents") => {
                    let asked: Vec<String> = body["sha256"].as_array().unwrap().iter().filter_map(Value::as_str).map(str::to_string).collect();
                    // Two per answer: the client asks again for the rest.
                    let contents: Vec<Value> = asked.iter().take(2).map(|s| json!({ "sha256": s, "text": if st.tamper { "tampered".to_string() } else { st.blobs[s].clone() } })).collect();
                    Ok((200, json!({ "contents": contents, "remaining": asked.iter().skip(2).collect::<Vec<_>>() })))
                }
                other => panic!("unexpected call {other:?}"),
            }
        }));
        (api, state)
    }

    #[tokio::test]
    async fn bob_shares_and_alice_gets_an_exact_copy_and_sharing_again_uploads_only_changes() {
        let (api, state) = fake_server();
        let client = TeamClient::new(api, PROJECT, "dev-1").unwrap();
        let bob = tmp();
        write(bob.path(), "src/index.ts", b"export const a = 1;\r\n");
        write(bob.path(), "src/copy.ts", b"export const a = 1;\r\n");
        write(bob.path(), "package.json", b"{}\n");
        write(bob.path(), ".env", b"TOKEN=x\n");
        write(bob.path(), "node_modules/x/index.js", b"x\n");
        write(bob.path(), "notes/refused.md", b"SERVER_REFUSES\n");
        // Large enough to need several upload requests.
        for i in 0..8 {
            write(bob.path(), &format!("data/big{i}.txt"), format!("{i}{}", "z".repeat(400 * 1024)).as_bytes());
        }
        let published = publish_folder(&client, bob.path().to_path_buf(), no_progress()).await.unwrap();
        assert!(state.lock().uploads >= 2, "chunked");
        assert_eq!(published.unchanged, 0);
        let reasons: BTreeMap<String, String> = published.meta.withheld.iter().map(|w| (w.path.clone(), w.reason.clone())).collect();
        assert_eq!(reasons.get(".env").map(String::as_str), Some("sensitive"));
        assert_eq!(reasons.get("node_modules").map(String::as_str), Some("ignored"));
        assert_eq!(reasons.get("notes/refused.md").map(String::as_str), Some("secret"));

        let alice = tmp();
        let data = tmp();
        let (m, texts) = fetch(&client, &published.meta.snapshot_id, no_progress()).await.unwrap();
        assert_eq!(m.files.len(), 11);
        let base = SyncBase::load(data.path(), PROJECT, "ws-alice", BOB);
        let cs = to_changeset(alice.path(), &m, &texts, &base);
        let results = apply::execute(alice.path(), &apply::incoming_dir(data.path(), PROJECT, &m.meta.snapshot_id), apply::plan_all(alice.path(), &cs));
        assert!(results.iter().all(|r| r.outcome == "applied"), "{results:?}");
        for f in &m.files {
            assert_eq!(std::fs::read(alice.path().join(&f.path)).unwrap(), std::fs::read(bob.path().join(&f.path)).unwrap(), "{} byte-equal", f.path);
        }
        assert!(!alice.path().join(".env").exists());

        // Bob changes one file: only that content is uploaded again.
        std::fs::remove_file(bob.path().join("notes/refused.md")).unwrap();
        write(bob.path(), "src/index.ts", b"export const a = 2;\r\n");
        let before = state.lock().uploads;
        let again = publish_folder(&client, bob.path().to_path_buf(), no_progress()).await.unwrap();
        assert_eq!((again.uploaded, state.lock().uploads - before), (1, 1));
        assert_eq!(latest(&client).await.unwrap()[0].snapshot_id, again.meta.snapshot_id);

        // A content that does not match its hash is never accepted.
        state.lock().tamper = true;
        assert_eq!(fetch(&client, &again.meta.snapshot_id, no_progress()).await.unwrap_err(), TeamError::InvalidResponse("snapshot contents"));
    }
}
