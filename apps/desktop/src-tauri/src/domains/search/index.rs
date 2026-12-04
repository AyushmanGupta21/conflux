//! Workspace search index (port of `search/searchIndex.ts`).
//!
//! Holds the workspace-relative paths of indexed files plus the top-level symbols of JS/TS/Python
//! sources. The crawl uses the `ignore` walker (respects `.gitignore`, `.ignore` and
//! `.confluxignore`, skips hidden entries, never follows links, so it never leaves the
//! workspace) plus the TS ignore list and the generated-file filter. Memory stays bounded:
//! at most `min(50 000, maxSearchIndexNodes)` paths, and files over 2 MB are never read.
//!
//! A generation counter makes a crawl for a previous workspace stop as soon as another
//! workspace is opened; results are published in batches so a large repository is
//! searchable while it is still being crawled.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::SeqCst};
use std::sync::Arc;

use ignore::gitignore::Gitignore;
use ignore::WalkBuilder;
use parking_lot::{Mutex, RwLock};
use serde::Serialize;

use super::generated;
use super::symbols::{self, SymbolEntry};
use crate::fs::pathsafe;
use crate::fs::watcher::FileChange;

pub const MAX_INDEXED_FILES: usize = 50_000;
pub const MAX_SEARCH_FILE_SIZE_BYTES: u64 = 2 * 1024 * 1024;
const IGNORED_DIRECTORIES: [&str; 9] = ["node_modules", ".git", "dist", "out", "build", ".turbo", ".next", ".vscode", ".idea"];
const BATCH: usize = 256;
/// Full-text search covers the whole index (like VS Code's ripgrep search) but stops at the
/// result limit or this time budget, whichever comes first, so the UI stays responsive.
const CONTENT_SCAN_BUDGET: std::time::Duration = std::time::Duration::from_secs(4);
const ALL_SCAN_FILES: usize = 10;
const PREVIEW_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryType {
    All,
    Path,
    Content,
    Symbol,
}

impl QueryType {
    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "all" => Self::All,
            "path" => Self::Path,
            "content" => Self::Content,
            "symbol" => Self::Symbol,
            _ => return None,
        })
    }
}

/// Mirrors `searchMatchSchema` (optional fields are omitted, never null).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchMatch {
    pub relative_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
    pub score: u32,
    pub match_type: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol_kind: Option<&'static str>,
}

/// Mirrors `searchIndexingStatusSchema`.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IndexingStatus {
    pub is_indexing: bool,
    pub total_queued: u64,
    pub high_priority_queued: u64,
    pub medium_priority_queued: u64,
    pub low_priority_queued: u64,
    pub total_indexed: u64,
    pub ignored_files_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_file: Option<String>,
}

#[derive(Default)]
struct Inner {
    workspace_id: Option<String>,
    root: Option<PathBuf>,
    paths: BTreeSet<String>,
    symbols: HashMap<String, Vec<SymbolEntry>>,
    gitignore: Option<Gitignore>,
}

pub struct SearchIndex {
    inner: RwLock<Inner>,
    generation: AtomicU64,
    max_nodes: AtomicUsize,
    indexing: AtomicBool,
    ignored: Arc<AtomicU64>,
    active_file: Mutex<Option<String>>,
}

impl Default for SearchIndex {
    fn default() -> Self {
        Self {
            inner: RwLock::default(),
            generation: AtomicU64::new(0),
            max_nodes: AtomicUsize::new(MAX_INDEXED_FILES),
            indexing: AtomicBool::new(false),
            ignored: Arc::default(),
            active_file: Mutex::new(None),
        }
    }
}

/// Symbols of an indexable file, or `None` when it isn't one / is too big / unreadable.
fn read_symbols(path: &Path, rel: &str) -> Option<Vec<SymbolEntry>> {
    let ext = symbols::extension(rel);
    if !symbols::is_indexable_extension(ext) {
        return None;
    }
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_SEARCH_FILE_SIZE_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    Some(symbols::extract(&String::from_utf8_lossy(&bytes), ext))
}

/// Ordered-subsequence match (`"sidx"` matches `"src/index.ts"`).
fn fuzzy_match(target: &str, query: &str) -> bool {
    let mut q = query.chars().peekable();
    for c in target.chars() {
        if q.peek() == Some(&c) {
            q.next();
        }
    }
    q.peek().is_none()
}

fn rank(lower_name: &str, lower_full: Option<&str>, lower_query: &str) -> u32 {
    if lower_name == lower_query {
        100
    } else if lower_name.starts_with(lower_query) {
        80
    } else if lower_name.contains(lower_query) {
        65
    } else if lower_full.is_some_and(|f| f.contains(lower_query)) {
        50
    } else if fuzzy_match(lower_full.unwrap_or(lower_name), lower_query) {
        30
    } else {
        0
    }
}

fn by_score(matches: &mut [SearchMatch]) {
    matches.sort_by(|a, b| b.score.cmp(&a.score).then(a.relative_path.len().cmp(&b.relative_path.len())));
}

impl SearchIndex {
    pub fn new() -> Self {
        Self::default()
    }

    /// Effective path cap: the TS hard cap, lowered by `maxSearchIndexNodes`.
    pub fn cap(&self) -> usize {
        self.max_nodes.load(SeqCst).min(MAX_INDEXED_FILES)
    }

    pub fn indexed_count(&self) -> usize {
        self.inner.read().paths.len()
    }

    pub fn workspace_root(&self) -> Option<(String, PathBuf)> {
        let inner = self.inner.read();
        Some((inner.workspace_id.clone()?, inner.root.clone()?))
    }

    /// Resets the index to `workspace_id` and returns the generation its crawl must carry.
    pub fn begin(&self, workspace_id: &str, root: &Path) -> u64 {
        let generation = self.generation.fetch_add(1, SeqCst) + 1;
        let (gitignore, _) = Gitignore::new(root.join(".gitignore"));
        *self.inner.write() = Inner {
            workspace_id: Some(workspace_id.to_string()),
            root: Some(root.to_path_buf()),
            gitignore: Some(gitignore),
            ..Inner::default()
        };
        self.ignored.store(0, SeqCst);
        self.indexing.store(true, SeqCst);
        generation
    }

    /// Blocking. Indexes `priority` (the last-active file) first so it is searchable at once,
    /// then crawls the whole workspace.
    pub fn crawl(&self, generation: u64, priority: Option<&str>) {
        let root = match self.inner.read().root.clone() {
            Some(r) if self.generation.load(SeqCst) == generation => r,
            _ => return,
        };
        if let Some(rel) = priority.filter(|p| !p.is_empty()) {
            if let Ok(abs) = pathsafe::resolve_within(&root, rel) {
                if abs.is_file() {
                    let norm = rel.replace('\\', "/");
                    let syms = read_symbols(&abs, &norm);
                    self.flush(generation, &mut vec![(norm, syms)]);
                }
            }
        }
        self.walk(generation, &root, None);
        if self.generation.load(SeqCst) == generation {
            self.indexing.store(false, SeqCst);
            *self.active_file.lock() = None;
        }
    }

    pub fn set_workspace(&self, workspace_id: &str, root: &Path, priority: Option<&str>) {
        let generation = self.begin(workspace_id, root);
        self.crawl(generation, priority);
    }

    /// Stops any crawl and forgets the workspace.
    pub fn clear(&self) {
        self.generation.fetch_add(1, SeqCst);
        *self.inner.write() = Inner::default();
        self.indexing.store(false, SeqCst);
        *self.active_file.lock() = None;
    }

    /// Publishes a batch; `false` once the generation is stale or the index is full.
    fn flush(&self, generation: u64, batch: &mut Vec<(String, Option<Vec<SymbolEntry>>)>) -> bool {
        let cap = self.cap();
        let mut inner = self.inner.write();
        if self.generation.load(SeqCst) != generation {
            batch.clear();
            return false;
        }
        if let Some((last, _)) = batch.last() {
            *self.active_file.lock() = Some(last.clone());
        }
        for (rel, syms) in batch.drain(..) {
            if inner.paths.len() >= cap && !inner.paths.contains(&rel) {
                return false;
            }
            match syms {
                Some(s) => inner.symbols.insert(rel.clone(), s),
                None => inner.symbols.remove(&rel),
            };
            inner.paths.insert(rel);
        }
        inner.paths.len() < cap
    }

    /// Walks the workspace (or only `only_under` and its ancestors) into the index.
    fn walk(&self, generation: u64, root: &Path, only_under: Option<&str>) {
        let mut builder = WalkBuilder::new(root);
        builder
            .hidden(true)
            .parents(false)
            .ignore(true)
            .git_ignore(true)
            .git_global(false)
            .git_exclude(true)
            .require_git(false)
            .follow_links(false)
            .add_custom_ignore_filename(".confluxignore");
        let filter_root = root.to_path_buf();
        let only = only_under.map(|s| s.trim_matches('/').to_string());
        let ignored = self.ignored.clone();
        builder.filter_entry(move |entry| {
            let Some(rel) = pathsafe::to_relative(&filter_root, entry.path()) else { return false };
            if rel.is_empty() {
                return true;
            }
            if let Some(only) = &only {
                let inside = rel == *only || rel.starts_with(&format!("{only}/"));
                let ancestor = only.starts_with(&format!("{rel}/"));
                if !inside && !ancestor {
                    return false;
                }
            }
            if entry.file_type().is_some_and(|t| t.is_dir()) {
                let name = entry.file_name().to_string_lossy();
                if generated::is_artifact_dir(&name) {
                    ignored.fetch_add(1, SeqCst);
                    return false;
                }
                if IGNORED_DIRECTORIES.contains(&name.as_ref()) {
                    return false;
                }
            }
            true
        });

        let mut batch = Vec::with_capacity(BATCH);
        for (n, result) in builder.build().enumerate() {
            if n % 64 == 0 && self.generation.load(SeqCst) != generation {
                return;
            }
            let Ok(entry) = result else { continue };
            // Regular files only: links are never followed out of the workspace.
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                continue;
            }
            let Some(rel) = pathsafe::to_relative(root, entry.path()) else { continue };
            if rel.is_empty() {
                continue;
            }
            if generated::should_ignore(&rel) {
                self.ignored.fetch_add(1, SeqCst);
                continue;
            }
            let syms = read_symbols(entry.path(), &rel);
            batch.push((rel, syms));
            if batch.len() >= BATCH && !self.flush(generation, &mut batch) {
                return;
            }
        }
        self.flush(generation, &mut batch);
    }

    /// Would the crawl have skipped this path? (Same rules, applied to a single change.)
    fn excluded(&self, inner: &Inner, rel: &str, is_dir: bool) -> bool {
        let segments: Vec<&str> = rel.split('/').collect();
        let dirs = if is_dir { &segments[..] } else { &segments[..segments.len() - 1] };
        if segments.iter().any(|s| s.starts_with('.'))
            || dirs.iter().any(|d| IGNORED_DIRECTORIES.contains(d) || generated::is_artifact_dir(d))
            || (!is_dir && generated::should_ignore(rel))
        {
            return true;
        }
        inner.gitignore.as_ref().is_some_and(|g| g.matched_path_or_any_parents(Path::new(rel), is_dir).is_ignore())
    }

    /// Blocking. Incremental update from the workspace watcher.
    pub fn handle_file_changed(&self, change: &FileChange) {
        let norm = change.relative_path.replace('\\', "/").trim_matches('/').to_string();
        if norm.is_empty() {
            return;
        }
        let generation = self.generation.load(SeqCst);
        let root = {
            let inner = self.inner.read();
            let Some(root) = inner.root.clone() else { return };
            if change.kind != "deleted" && self.excluded(&inner, &norm, change.is_directory) {
                return;
            }
            root
        };

        if change.kind == "deleted" {
            // A removed folder can't be stat'ed, so drop the path and anything beneath it.
            let prefix = format!("{norm}/");
            let mut inner = self.inner.write();
            inner.paths.remove(&norm);
            inner.symbols.remove(&norm);
            let nested: Vec<String> = inner.paths.range(prefix.clone()..).take_while(|p| p.starts_with(&prefix)).cloned().collect();
            for p in &nested {
                inner.paths.remove(p);
                inner.symbols.remove(p);
            }
            return;
        }

        let Ok(abs) = pathsafe::resolve_within(&root, &norm) else { return };
        let Ok(meta) = std::fs::metadata(&abs) else { return };
        if meta.is_file() {
            let syms = read_symbols(&abs, &norm);
            let cap = self.cap();
            let mut inner = self.inner.write();
            if self.generation.load(SeqCst) != generation {
                return;
            }
            if inner.paths.len() < cap || inner.paths.contains(&norm) {
                match syms {
                    Some(s) => inner.symbols.insert(norm.clone(), s),
                    None => inner.symbols.remove(&norm),
                };
                inner.paths.insert(norm);
            }
        } else if meta.is_dir() && change.kind == "created" {
            self.walk(generation, &root, Some(&norm));
        }
    }

    /// Blocking (content search reads files). Results for any other workspace are empty.
    pub fn query(&self, workspace_id: &str, query: &str, kind: QueryType, max_results: usize) -> Vec<SearchMatch> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        let lower_query = trimmed.to_lowercase();
        let inner = self.inner.read();
        let Some(root) = inner.root.clone().filter(|_| inner.workspace_id.as_deref() == Some(workspace_id)) else {
            return Vec::new();
        };

        let mut matches = Vec::new();
        if matches!(kind, QueryType::All | QueryType::Path) {
            for rel in &inner.paths {
                let lower_path = rel.to_lowercase();
                let basename = lower_path.rsplit('/').next().unwrap_or(&lower_path);
                let score = rank(basename, Some(&lower_path), &lower_query);
                if score > 0 {
                    matches.push(SearchMatch {
                        relative_path: rel.clone(),
                        line_number: None,
                        preview: None,
                        score,
                        match_type: "path",
                        symbol_name: None,
                        symbol_kind: None,
                    });
                }
            }
            by_score(&mut matches);
        }

        // Symbol search is its own explicit mode — mixing names into "all" would be noisy.
        if kind == QueryType::Symbol {
            for (rel, syms) in &inner.symbols {
                for s in syms {
                    let score = rank(&s.name.to_lowercase(), None, &lower_query);
                    if score > 0 {
                        matches.push(SearchMatch {
                            relative_path: rel.clone(),
                            line_number: Some(s.line_number),
                            preview: None,
                            score,
                            match_type: "symbol",
                            symbol_name: Some(s.name.clone()),
                            symbol_kind: Some(s.kind),
                        });
                    }
                }
            }
            by_score(&mut matches);
        }

        let files_to_scan: Vec<String> = match kind {
            QueryType::Content => inner.paths.iter().cloned().collect(),
            QueryType::All if matches.len() < max_results => {
                matches.iter().take(ALL_SCAN_FILES).map(|m| m.relative_path.clone()).collect()
            }
            _ => Vec::new(),
        };
        drop(inner);

        let needle = regex::RegexBuilder::new(&regex::escape(trimmed)).case_insensitive(true).build();
        let started = std::time::Instant::now();
        'files: for rel in files_to_scan {
            if matches.len() >= max_results || started.elapsed() > CONTENT_SCAN_BUDGET {
                break;
            }
            let Ok(abs) = pathsafe::resolve_within(&root, &rel) else { continue };
            match std::fs::metadata(&abs) {
                Ok(m) if m.is_file() && m.len() <= MAX_SEARCH_FILE_SIZE_BYTES => {}
                _ => continue,
            }
            let Ok(bytes) = std::fs::read(&abs) else { continue };
            // Skip binary files (a NUL byte near the start), as ripgrep does.
            if bytes.iter().take(8000).any(|b| *b == 0) {
                continue;
            }
            let content = String::from_utf8_lossy(&bytes);
            // Cheap whole-file check first: most files don't match at all.
            if let Ok(re) = &needle {
                if !re.is_match(&content) {
                    continue;
                }
            }
            for (i, line) in content.split('\n').enumerate() {
                let line = line.strip_suffix('\r').unwrap_or(line);
                let hit = match &needle {
                    Ok(re) => re.is_match(line),
                    Err(_) => line.to_lowercase().contains(&lower_query),
                };
                if hit {
                    matches.push(SearchMatch {
                        relative_path: rel.clone(),
                        line_number: Some((i + 1) as u32),
                        preview: Some(line.trim().chars().take(PREVIEW_CHARS).collect()),
                        score: 75,
                        match_type: "content",
                        symbol_name: None,
                        symbol_kind: None,
                    });
                    if matches.len() >= max_results {
                        break 'files;
                    }
                }
            }
        }

        matches.truncate(max_results);
        matches
    }

    pub fn status(&self) -> IndexingStatus {
        IndexingStatus {
            is_indexing: self.indexing.load(SeqCst),
            total_queued: 0,
            high_priority_queued: 0,
            medium_priority_queued: 0,
            low_priority_queued: 0,
            total_indexed: self.indexed_count() as u64,
            ignored_files_count: self.ignored.load(SeqCst),
            active_file: if self.indexing.load(SeqCst) { self.active_file.lock().clone() } else { None },
        }
    }

    /// Applies `maxSearchIndexNodes`, evicting paths beyond the new cap.
    pub fn set_max_nodes(&self, max_nodes: usize) {
        self.max_nodes.store(max_nodes.max(1), SeqCst);
        let cap = self.cap();
        let mut inner = self.inner.write();
        while inner.paths.len() > cap {
            if let Some(p) = inner.paths.pop_last() {
                inner.symbols.remove(&p);
            }
        }
    }

    /// Memory pressure: drops the symbols of a fraction of files (they return on change).
    pub fn trim_symbols(&self, ratio: f64) -> usize {
        let mut inner = self.inner.write();
        let n = (inner.symbols.len() as f64 * ratio).floor() as usize;
        let victims: Vec<String> = inner.symbols.keys().take(n).cloned().collect();
        for v in &victims {
            inner.symbols.remove(v);
        }
        victims.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        root: PathBuf,
        index: SearchIndex,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("conflux-search-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(dir.join("src")).unwrap();
            let root = pathsafe::canonical(&dir).unwrap();
            let f = Self { root, index: SearchIndex::new() };
            f.write("README.md", "# Project Readme\nWelcome to Conflux!");
            f.write("src/index.ts", "export const startApp = () => 42;");
            f.write("src/config.json", r#"{"env": "development"}"#);
            f.write("node_modules/ignore.js", "ignored");
            f.write("dist/bundle.js", "ignored");
            f.write("pnpm-lock.yaml", "ignored");
            f.write(".hidden/secret.ts", "export const hidden = () => 1;");
            f.write("generated/out.ts", "ignored by .gitignore");
            f.write(".gitignore", "generated/\n");
            f
        }
        fn write(&self, rel: &str, content: &str) {
            let path = self.root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, content).unwrap();
        }
        fn open(&self, id: &str, priority: Option<&str>) {
            self.index.set_workspace(id, &self.root, priority);
        }
        fn change(&self, kind: &'static str, rel: &str, is_directory: bool) {
            self.index.handle_file_changed(&FileChange { kind, relative_path: rel.into(), is_directory });
        }
        fn q(&self, query: &str, kind: QueryType) -> Vec<SearchMatch> {
            self.index.query("ws-1", query, kind, 50)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn crawl_respects_ignore_rules_and_generated_filter() {
        let f = Fixture::new();
        f.open("ws-1", None);
        let paths: Vec<_> = f.index.inner.read().paths.iter().cloned().collect();
        assert_eq!(paths, vec!["README.md", "src/config.json", "src/index.ts"]);
        let status = f.index.status();
        assert!(!status.is_indexing);
        assert_eq!(status.total_indexed, 3);
        assert!(status.ignored_files_count >= 2, "dist/ and the lockfile are counted as ignored");
        let json = serde_json::to_value(&status).unwrap();
        assert!(json.get("activeFile").is_none());
    }

    #[test]
    fn path_content_and_symbol_queries() {
        let f = Fixture::new();
        f.open("ws-1", None);

        let path = f.q("index", QueryType::Path);
        assert_eq!(path[0].relative_path, "src/index.ts");
        assert_eq!(path[0].match_type, "path");
        assert!(path[0].score >= 80);
        assert_eq!(f.q("sidx", QueryType::Path)[0].score, 30, "fuzzy subsequence match");

        let content = f.q("startApp", QueryType::Content);
        assert_eq!(content.len(), 1);
        assert_eq!((content[0].relative_path.as_str(), content[0].line_number), ("src/index.ts", Some(1)));
        assert!(content[0].preview.as_deref().unwrap().contains("startApp"));

        let symbol = f.q("startApp", QueryType::Symbol);
        assert_eq!(symbol.len(), 1);
        assert_eq!(
            serde_json::to_value(&symbol[0]).unwrap(),
            serde_json::json!({
                "relativePath": "src/index.ts", "lineNumber": 1, "score": 100,
                "matchType": "symbol", "symbolName": "startApp", "symbolKind": "variable"
            })
        );
        assert!(f.q("startApp", QueryType::All).iter().all(|m| m.match_type != "symbol"));
        assert!(f.index.query("another-ws", "index", QueryType::All, 50).is_empty());
        assert!(f.q("   ", QueryType::All).is_empty());
        assert_eq!(f.index.query("ws-1", "e", QueryType::Path, 1).len(), 1, "maxResults is honoured");
    }

    #[test]
    fn incremental_create_modify_delete() {
        let f = Fixture::new();
        f.open("ws-1", None);

        f.write("src/utils.ts", "export class HelperUtil {}");
        f.change("created", "src/utils.ts", false);
        assert_eq!(f.index.indexed_count(), 4);
        assert_eq!(f.q("HelperUtil", QueryType::Symbol)[0].relative_path, "src/utils.ts");

        f.write("src/index.ts", "export function renamedFn() { return 1; }");
        f.change("modified", "src/index.ts", false);
        assert!(f.q("startApp", QueryType::Symbol).is_empty());
        assert_eq!(f.q("renamedFn", QueryType::Symbol)[0].symbol_kind, Some("function"));

        f.change("deleted", "src/utils.ts", false);
        assert_eq!(f.index.indexed_count(), 3);
        assert!(f.q("utils", QueryType::Path).is_empty());
        assert!(f.q("HelperUtil", QueryType::Symbol).is_empty());

        // Ignored changes never enter the index; a new folder is crawled; deleting it drops its files.
        f.write("dist/later.js", "x");
        f.change("created", "dist/later.js", false);
        f.write("generated/new.ts", "x");
        f.change("created", "generated/new.ts", false);
        f.change("created", "src/ghost.ts", false);
        assert_eq!(f.index.indexed_count(), 3);
        f.write("lib/a/b.ts", "export function deep() {}");
        f.write("lib/a/c.py", "def other(): pass");
        f.change("created", "lib", true);
        assert_eq!(f.index.indexed_count(), 5);
        assert_eq!(f.q("deep", QueryType::Symbol).len(), 1);
        f.change("deleted", "lib", false);
        assert_eq!(f.index.indexed_count(), 3);
    }

    #[test]
    fn priority_file_and_caps() {
        let f = Fixture::new();
        f.open("ws-2", Some("src/config.json"));
        assert!(f.index.query("ws-2", "config", QueryType::Path, 50).iter().any(|m| m.relative_path == "src/config.json"));
        f.open("ws-3", Some("src/does-not-exist.ts"));
        assert_eq!(f.index.indexed_count(), 3);
        f.open("ws-4", Some("../../outside.ts"));
        assert_eq!(f.index.indexed_count(), 3, "a priority path outside the workspace is ignored");

        f.index.set_max_nodes(2);
        assert_eq!(f.index.indexed_count(), 2);
        f.open("ws-1", None);
        assert_eq!(f.index.indexed_count(), 2, "the crawl stops at the cap");
        f.write("src/more.ts", "x");
        f.change("created", "src/more.ts", false);
        assert_eq!(f.index.indexed_count(), 2);
        f.index.set_max_nodes(MAX_INDEXED_FILES);
        assert_eq!(f.index.cap(), MAX_INDEXED_FILES);
    }

    #[test]
    fn a_new_workspace_replaces_the_old_index() {
        let f = Fixture::new();
        f.open("ws-1", None);
        let generation = f.index.begin("ws-9", &f.root);
        assert_eq!(f.index.indexed_count(), 0);
        assert!(f.index.status().is_indexing);
        f.index.crawl(generation - 1, None); // a stale crawl publishes nothing
        assert_eq!(f.index.indexed_count(), 0);
        f.index.crawl(generation, None);
        assert_eq!(f.index.indexed_count(), 3);
        assert!(f.q("index", QueryType::All).is_empty(), "queries for the old workspace return nothing");
        f.index.clear();
        assert_eq!(f.index.indexed_count(), 0);
    }
}
