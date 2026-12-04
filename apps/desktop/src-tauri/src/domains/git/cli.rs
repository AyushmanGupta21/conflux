//! Git CLI service (port of `git/gitCliService.ts`).
//!
//! Every git invocation goes through `services::process::run`: program + argument array (never
//! a shell string), sanitised environment with `GIT_TERMINAL_PROMPT=0` (git must never block on
//! an interactive credential prompt), bounded output and a timeout. Error text is scrubbed of
//! URL credentials and known secret shapes before it can reach the renderer or a log.

use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;

use crate::error::IpcError;
use crate::services::process::{self, Spec};
use crate::services::redact;

pub const GIT_TIMEOUT: Duration = Duration::from_secs(15);
/// Fetch/pull/push touch the network: a slow remote is not cut off at the local bound.
pub const NETWORK_TIMEOUT: Duration = Duration::from_secs(45);
/// Clones can be large; still bounded so a stalled transfer cannot hang forever.
pub const CLONE_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MAX_OUTPUT: usize = 10 * 1024 * 1024;

static IN_FLIGHT: AtomicUsize = AtomicUsize::new(0);

/// Git processes currently running; used to defer update restarts (docs/deployment.md #100).
pub fn commands_in_flight() -> usize {
    IN_FLIGHT.load(Ordering::SeqCst)
}

struct InFlight;

impl InFlight {
    fn start() -> Self {
        IN_FLIGHT.fetch_add(1, Ordering::SeqCst);
        InFlight
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        IN_FLIGHT.fetch_sub(1, Ordering::SeqCst);
    }
}

pub const GIT_NOT_FOUND_MESSAGE: &str = "Git could not be started. CONFLUX could not locate Git on this machine.";

#[derive(Debug, Clone, thiserror::Error)]
pub enum GitError {
    #[error("{GIT_NOT_FOUND_MESSAGE}")]
    NotFound,
    #[error("{message}")]
    Command { message: String, stderr: String, exit_code: Option<i32> },
}

impl GitError {
    fn command(message: impl Into<String>) -> Self {
        GitError::Command { message: message.into(), stderr: String::new(), exit_code: None }
    }
}

/// Mirrors `translateGitError`: missing git → NOT_FOUND, a failed command → INVALID_PAYLOAD
/// carrying git's own (scrubbed) explanation.
impl From<GitError> for IpcError {
    fn from(e: GitError) -> Self {
        match e {
            GitError::NotFound => IpcError::not_found(GIT_NOT_FOUND_MESSAGE),
            GitError::Command { message, stderr, .. } => IpcError::invalid(if stderr.is_empty() { message } else { stderr }),
        }
    }
}

static URL_USERINFO: Lazy<Regex> = Lazy::new(|| Regex::new(r"([A-Za-z][A-Za-z0-9+.-]*://)[^/@\s]+@").expect("valid regex"));

/// Removes `user:token@` from URLs and redacts known secret shapes.
pub fn scrub(text: &str) -> String {
    redact::redact(&URL_USERINFO.replace_all(text, "$1"))
}

pub struct Captured {
    pub stdout: String,
    pub stderr: String,
}

pub async fn run_capture(args: &[&str], cwd: &Path, timeout: Duration) -> Result<Captured, GitError> {
    run_capture_with(args, cwd, timeout, &[], None).await
}

/// [`run`] with extra environment (e.g. `GIT_INDEX_FILE` for a temporary index) and stdin.
pub async fn run_env(args: &[&str], cwd: &Path, extra_env: &[(&str, &str)], stdin: Option<Vec<u8>>) -> Result<String, GitError> {
    Ok(run_capture_with(args, cwd, GIT_TIMEOUT, extra_env, stdin).await?.stdout)
}

async fn run_capture_with(args: &[&str], cwd: &Path, timeout: Duration, extra_env: &[(&str, &str)], stdin: Option<Vec<u8>>) -> Result<Captured, GitError> {
    let _guard = InFlight::start();
    let args: Vec<String> = args.iter().map(|a| (*a).to_string()).collect();
    let mut overrides = vec![("GIT_TERMINAL_PROMPT", "0")];
    overrides.extend_from_slice(extra_env);
    let env = process::sanitized_env(&overrides);
    let spec = Spec { max_output_bytes: MAX_OUTPUT, stdin, ..Spec::new("git", &args).cwd(cwd).timeout(timeout).env(env) };
    // Boxed: the process future holds two 16 KB read buffers; keep it off callers' stacks.
    let out = match Box::pin(process::run(spec)).await {
        Ok(out) => out,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(GitError::NotFound),
        Err(e) => return Err(GitError::command(scrub(&e.to_string()))),
    };
    if out.timed_out {
        return Err(GitError::command(format!("Git did not finish within {} seconds.", timeout.as_secs())));
    }
    if !out.success() {
        let stderr = scrub(out.stderr.trim());
        let message = if stderr.is_empty() {
            format!("Git command failed (exit code {}).", out.code.map(|c| c.to_string()).unwrap_or_else(|| "unknown".into()))
        } else {
            stderr.clone()
        };
        return Err(GitError::Command { message, stderr, exit_code: out.code });
    }
    if out.truncated {
        return Err(GitError::command("Git produced more output than CONFLUX can display (10 MB)."));
    }
    Ok(Captured { stdout: out.stdout, stderr: out.stderr })
}

pub async fn run(args: &[&str], cwd: &Path) -> Result<String, GitError> {
    Ok(run_capture(args, cwd, GIT_TIMEOUT).await?.stdout)
}

pub async fn run_with_timeout(args: &[&str], cwd: &Path, timeout: Duration) -> Result<String, GitError> {
    Ok(run_capture(args, cwd, timeout).await?.stdout)
}

/// Values that end up as a positional git argument (branch, remote, revision) must never be
/// parsed as an option.
pub fn is_option_like(value: &str) -> bool {
    value.starts_with('-')
}

fn non_empty_lines(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).filter(|l| !l.is_empty())
}

// ------------------------------------------------------------------ status

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    pub path: String,
    pub status: &'static str,
    pub staged: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StatusResult {
    pub is_git_repo: bool,
    pub current_branch: Option<String>,
    pub tracking_branch: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    pub files: Vec<FileStatus>,
}

impl StatusResult {
    pub fn not_a_repo() -> Self {
        Self { is_git_repo: false, current_branch: None, tracking_branch: None, ahead: 0, behind: 0, files: Vec::new() }
    }
}

static UNBORN: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"^(?:No commits yet|Initial commit) on (\S+?)(?:\.\.\.(\S+))?$").expect("valid regex"));
static BRACKET: Lazy<Regex> = Lazy::new(|| Regex::new(r"\[(.*)\]").expect("valid regex"));
static AHEAD: Lazy<Regex> = Lazy::new(|| Regex::new(r"ahead (\d+)").expect("valid regex"));
static BEHIND: Lazy<Regex> = Lazy::new(|| Regex::new(r"behind (\d+)").expect("valid regex"));

fn some_non_empty(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

/// Parses `git status --porcelain=v1 -b -uall`.
pub fn parse_status(output: &str) -> StatusResult {
    let lines: Vec<&str> = non_empty_lines(output).collect();
    let mut result = StatusResult { is_git_repo: true, ..StatusResult::not_a_repo() };

    if let Some(first) = lines.first().filter(|l| l.starts_with("## ")) {
        // branch...tracking [ahead X, behind Y] | "No commits yet on <branch>" (git >= 2.15,
        // unborn branch; older git printed "Initial commit on <branch>") | HEAD (no branch)
        let header = first[3..].trim();
        if let Some(c) = UNBORN.captures(header) {
            result.current_branch = c.get(1).map(|m| m.as_str().to_string());
            result.tracking_branch = c.get(2).map(|m| m.as_str().to_string());
        } else if !header.starts_with("HEAD (no branch)") {
            let branch_part = header.split(' ').next().unwrap_or("");
            if branch_part.contains("...") {
                let mut parts = branch_part.split("...");
                result.current_branch = parts.next().and_then(some_non_empty);
                result.tracking_branch = parts.next().and_then(some_non_empty);
            } else {
                result.current_branch = some_non_empty(branch_part);
            }
            if let Some(details) = BRACKET.captures(header).and_then(|c| c.get(1)).map(|m| m.as_str()) {
                if let Some(n) = AHEAD.captures(details).and_then(|c| c[1].parse().ok()) {
                    result.ahead = n;
                }
                if let Some(n) = BEHIND.captures(details).and_then(|c| c[1].parse().ok()) {
                    result.behind = n;
                }
            }
        }
    }

    for line in lines.iter().skip(1) {
        if line.chars().count() < 4 || !line.is_char_boundary(2) || !line.is_char_boundary(3) {
            continue;
        }
        let bytes = line.as_bytes();
        let (x, y) = (bytes[0] as char, bytes[1] as char);
        let raw_path = line[3..].trim();
        // Renames are reported as "old -> new": keep the new path.
        let path = match raw_path.split_once(" -> ") {
            Some((_, new)) => new.to_string(),
            None => raw_path.to_string(),
        };

        if x == '?' && y == '?' {
            result.files.push(FileStatus { path, status: "untracked", staged: false });
            continue;
        }
        if x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D') {
            result.files.push(FileStatus { path, status: "conflicted", staged: false });
            continue;
        }
        if x != ' ' && x != '?' {
            let status = match x {
                'A' => "added",
                'D' => "deleted",
                _ => "modified",
            };
            result.files.push(FileStatus { path: path.clone(), status, staged: true });
        }
        if y != ' ' && y != '?' {
            let status = if y == 'D' { "deleted" } else { "modified" };
            result.files.push(FileStatus { path, status, staged: false });
        }
    }
    result
}

pub async fn get_status(root: &Path) -> Result<StatusResult, GitError> {
    Ok(parse_status(&run(&["status", "--porcelain=v1", "-b", "-uall"], root).await?))
}

// ------------------------------------------------------------------ diff / branches

pub async fn get_diff(root: &Path, relative_path: Option<&str>, staged: bool) -> Result<String, GitError> {
    let mut args = vec!["diff"];
    if staged {
        args.push("--staged");
    }
    if let Some(p) = relative_path {
        args.extend(["--", p]);
    }
    run(&args, root).await
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: String,
    pub current: bool,
    pub is_remote: bool,
}

pub fn parse_branches(output: &str) -> Vec<BranchInfo> {
    non_empty_lines(output)
        .filter_map(|line| {
            let mut parts = line.split('|');
            let head = parts.next().map(str::trim).unwrap_or("");
            let name = parts.next().map(str::trim).filter(|n| !n.is_empty())?;
            Some(BranchInfo {
                name: name.to_string(),
                current: head == "*",
                is_remote: name.starts_with("origin/") || name.contains('/'),
            })
        })
        .collect()
}

pub async fn list_branches(root: &Path) -> Result<Vec<BranchInfo>, GitError> {
    Ok(parse_branches(&run(&["branch", "--all", "--format=%(HEAD)|%(refname:short)"], root).await?))
}

pub async fn switch_branch(root: &Path, branch: &str, create_new: bool) -> Result<String, GitError> {
    let args: Vec<&str> = if create_new { vec!["checkout", "-b", branch] } else { vec!["checkout", branch] };
    run(&args, root).await?;
    Ok(branch.to_string())
}

// ------------------------------------------------------------------ repository lifecycle

/// Clones `url` (already validated by `clone_url::validate`) into the new folder `destination`.
/// `--` ends option parsing; `ext::` transports are refused even if a config enables them.
pub async fn clone(url: &str, destination: &Path, cwd: &Path) -> Result<(), GitError> {
    let dest = destination.to_string_lossy();
    run_capture(&["-c", "protocol.ext.allow=never", "clone", "--", url, &dest], cwd, CLONE_TIMEOUT).await?;
    Ok(())
}

/// `git init` (honours the user's `init.defaultBranch`).
pub async fn init(directory: &Path) -> Result<(), GitError> {
    run(&["init"], directory).await?;
    Ok(())
}

pub async fn stage(root: &Path, paths: &[String]) -> Result<(), GitError> {
    let mut args = vec!["add", "--"];
    args.extend(paths.iter().map(String::as_str));
    run(&args, root).await?;
    Ok(())
}

pub async fn unstage(root: &Path, paths: &[String]) -> Result<(), GitError> {
    let mut args = vec!["restore", "--staged", "--"];
    args.extend(paths.iter().map(String::as_str));
    run(&args, root).await?;
    Ok(())
}

/// R2 (network; only remote-tracking refs change).
pub async fn fetch(root: &Path, remote: &str) -> Result<(), GitError> {
    run_with_timeout(&["fetch", remote], root, NETWORK_TIMEOUT).await?;
    Ok(())
}

/// R2 (network; mutates the working branch — never force/rebase by default).
pub async fn pull(root: &Path) -> Result<String, GitError> {
    let stdout = run_with_timeout(&["pull"], root, NETWORK_TIMEOUT).await?;
    Ok(non_empty_lines(&stdout).last().unwrap_or("Already up to date.").to_string())
}

/// R3 (external mutation — docs/security.md #24). Never force-pushes; the caller decides
/// whether the push may happen at all.
pub async fn push(root: &Path, branch: Option<&str>, set_upstream: bool) -> Result<String, GitError> {
    let remote = "origin";
    let mut args = vec!["push"];
    if set_upstream {
        let Some(branch) = branch else {
            return Err(GitError::command("A branch name is required to set an upstream."));
        };
        args.extend(["-u", remote, branch]);
    }
    // git push reports progress on stderr even on success; stdout is usually empty.
    let out = run_capture(&args, root, NETWORK_TIMEOUT).await?;
    let text = if out.stdout.is_empty() { out.stderr } else { out.stdout };
    Ok(non_empty_lines(&text).last().map(scrub).unwrap_or_else(|| "Pushed.".into()))
}

pub async fn rev_parse_head(root: &Path) -> String {
    match run(&["rev-parse", "HEAD"], root).await {
        Ok(s) => s.trim().to_string(),
        Err(_) => "unknown".into(),
    }
}

/// Provenance trailers appended to commit messages (`Conflux-Task: ...`).
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trailers {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub intent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provenance_id: Option<String>,
}

/// Appends `Conflux-*` trailers; the message is returned unchanged when there are none.
pub fn format_commit_message(base: &str, t: &Trailers) -> String {
    let pairs = [
        ("Conflux-Task", &t.task_id),
        ("Conflux-Agent", &t.agent_id),
        ("Conflux-Run", &t.run_id),
        ("Conflux-Intent", &t.intent_id),
        ("Conflux-Verification", &t.verification_id),
        ("Conflux-Provenance", &t.provenance_id),
    ];
    let mut lines = vec![base.trim().to_string(), String::new()];
    let mut added = false;
    for (key, value) in pairs {
        if let Some(v) = value.as_deref().filter(|v| !v.is_empty()) {
            lines.push(format!("{key}: {v}"));
            added = true;
        }
    }
    if added { lines.join("\n") } else { base.to_string() }
}

/// Commits the index. Returns the short hash and git's first output line.
pub async fn commit(root: &Path, message: &str, trailers: &Trailers) -> Result<(String, String), GitError> {
    let full = format_commit_message(message, trailers);
    let stdout = run(&["commit", "-m", &full], root).await?;
    let hash = match run(&["rev-parse", "--short", "HEAD"], root).await {
        Ok(s) => s.trim().to_string(),
        Err(_) => "unknown".into(),
    };
    let summary = stdout.split('\n').next().unwrap_or("").trim().to_string();
    Ok((hash, summary))
}

// ------------------------------------------------------------------ log

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    pub sha: String,
    pub author: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    pub date: String,
    pub message: String,
}

/// Parses `--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e` output (one extra record means "more").
pub fn parse_log(stdout: &str, max_count: usize) -> (Vec<Commit>, bool) {
    let records: Vec<&str> = stdout.split('\x1e').map(str::trim).filter(|r| !r.is_empty()).collect();
    let has_more = records.len() > max_count;
    let commits = records
        .into_iter()
        .take(max_count)
        .map(|record| {
            let mut f = record.split('\x1f');
            let sha = f.next().unwrap_or("").to_string();
            let author = f.next().unwrap_or("Unknown").to_string();
            let email = f.next().filter(|e| !e.is_empty()).map(str::to_string);
            let date = f.next().map(str::to_string).unwrap_or_else(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
            let message = f.next().unwrap_or("").to_string();
            Commit { sha, author, email, date, message }
        })
        .collect();
    (commits, has_more)
}

/// Paginated log; any git failure (e.g. no commits yet) yields an empty page, like the TS service.
pub async fn log_paginated(root: &Path, skip: u64, max_count: u64, path: Option<&str>) -> (Vec<Commit>, bool) {
    let skip_arg = format!("--skip={skip}");
    let max_arg = format!("--max-count={}", max_count.saturating_add(1));
    let mut args = vec!["log", skip_arg.as_str(), max_arg.as_str(), "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e"];
    if let Some(p) = path {
        args.extend(["--", p]);
    }
    match run(&args, root).await {
        Ok(stdout) => parse_log(&stdout, usize::try_from(max_count).unwrap_or(usize::MAX)),
        Err(_) => (Vec::new(), false),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::path::PathBuf;

    fn files(out: &str) -> Vec<(String, &'static str, bool)> {
        parse_status(out).files.into_iter().map(|f| (f.path, f.status, f.staged)).collect()
    }

    #[test]
    fn parses_branch_headers() {
        let r = parse_status("## main...origin/main\n");
        assert_eq!((r.current_branch.as_deref(), r.tracking_branch.as_deref(), r.ahead, r.behind), (Some("main"), Some("origin/main"), 0, 0));
        assert!(r.is_git_repo && r.files.is_empty());

        let r = parse_status("## feature/auth...origin/feature/auth [ahead 3, behind 2]\n");
        assert_eq!((r.current_branch.as_deref(), r.tracking_branch.as_deref(), r.ahead, r.behind), (Some("feature/auth"), Some("origin/feature/auth"), 3, 2));
        assert_eq!(parse_status("## x...origin/x [ahead 1]").behind, 0);
        assert_eq!(parse_status("## main...origin/main [behind 4]").behind, 4);

        let detached = parse_status("## HEAD (no branch)\n");
        assert_eq!((detached.current_branch, detached.tracking_branch), (None, None));

        let initial = parse_status("## Initial commit on main\n");
        assert_eq!(initial, StatusResult { is_git_repo: true, current_branch: Some("main".into()), ..StatusResult::not_a_repo() });

        let unborn = parse_status("## No commits yet on master\n?? notes.txt\n");
        assert_eq!(unborn.current_branch.as_deref(), Some("master"));
        assert_eq!(unborn.tracking_branch, None);
        assert_eq!(files("## No commits yet on master\r\n?? notes.txt\r\n"), vec![("notes.txt".into(), "untracked", false)]);

        let tracked = parse_status("## No commits yet on main...origin/main");
        assert_eq!((tracked.current_branch.as_deref(), tracked.tracking_branch.as_deref()), (Some("main"), Some("origin/main")));
    }

    #[test]
    fn parses_file_states() {
        let out = ["## main...origin/main", "?? new-file.txt", "A  staged-file.ts", " M unstaged-edit.ts", "D  deleted-file.js", "UU conflict.md", "MM both.json", " D legacy.ts"].join("\n");
        assert_eq!(
            files(&out),
            vec![
                ("new-file.txt".into(), "untracked", false),
                ("staged-file.ts".into(), "added", true),
                ("unstaged-edit.ts".into(), "modified", false),
                ("deleted-file.js".into(), "deleted", true),
                ("conflict.md".into(), "conflicted", false),
                ("both.json".into(), "modified", true),
                ("both.json".into(), "modified", false),
                ("legacy.ts".into(), "deleted", false),
            ]
        );
        assert_eq!(files("## main\nR  src/old.ts -> src/new.ts\n"), vec![("src/new.ts".into(), "modified", true)]);
        assert!(files("## main\nUU a\nAA b\nDD c\n").iter().all(|f| f.1 == "conflicted" && !f.2));
    }

    #[test]
    fn parses_branches_and_log() {
        let b = parse_branches("*|main\n |feature/x\n |origin/main\n |\n");
        assert_eq!(b.len(), 3);
        assert!(b[0].current && !b[0].is_remote);
        assert!(b[2].is_remote);

        let log = "a1\x1fAda\x1fada@x.dev\x1f2026-01-01T00:00:00+00:00\x1ffirst\x1e\nb2\x1fBob\x1f\x1f2026-01-02T00:00:00+00:00\x1fsecond\x1e\n";
        let (commits, more) = parse_log(log, 1);
        assert!(more);
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].email.as_deref(), Some("ada@x.dev"));
        let (all, more) = parse_log(log, 5);
        assert!(!more);
        assert_eq!(all[1].email, None);
        assert_eq!(all[1].message, "second");
    }

    #[test]
    fn trailers_and_scrubbing() {
        let t = Trailers { task_id: Some("TASK-101".into()), agent_id: Some("agent-x".into()), provenance_id: Some("prov-33".into()), ..Default::default() };
        let m = format_commit_message("feat: add core logic\n", &t);
        assert_eq!(m, "feat: add core logic\n\nConflux-Task: TASK-101\nConflux-Agent: agent-x\nConflux-Provenance: prov-33");
        assert_eq!(format_commit_message("chore: clean up", &Trailers::default()), "chore: clean up");

        let s = scrub("fatal: unable to access 'https://user:ghp_abcdefghijklmnopqrstuvwxyz0123456789AB@github.com/o/r.git/'");
        assert!(!s.contains("ghp_") && !s.contains("user:"), "{s}");
        assert!(s.contains("https://github.com/o/r.git"));
        let e: IpcError = GitError::NotFound.into();
        assert_eq!(e.code, "NOT_FOUND");
        assert!(e.message.contains("could not locate Git"));
    }

    // ---- real repositories (no network: a local bare repo stands in for the remote)

    pub struct TempDir(pub PathBuf);
    impl TempDir {
        pub fn new(prefix: &str) -> Self {
            let p = std::env::temp_dir().join(format!("{prefix}-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&p).unwrap();
            Self(dunce::canonicalize(&p).unwrap())
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    pub async fn git(args: &[&str], cwd: &Path) {
        run(args, cwd).await.unwrap_or_else(|e| panic!("git {args:?} failed: {e}"));
    }

    pub async fn repo_with_commit(prefix: &str) -> TempDir {
        let dir = TempDir::new(prefix);
        git(&["init", "-b", "main"], &dir.0).await;
        git(&["config", "user.name", "Conflux Tester"], &dir.0).await;
        git(&["config", "user.email", "test@conflux.dev"], &dir.0).await;
        git(&["config", "commit.gpgsign", "false"], &dir.0).await;
        std::fs::write(dir.0.join("README.md"), "# hello\n").unwrap();
        git(&["add", "README.md"], &dir.0).await;
        git(&["commit", "-m", "initial commit"], &dir.0).await;
        dir
    }

    #[tokio::test]
    async fn local_workflow_on_a_real_repository() {
        let work = repo_with_commit("conflux-git-work").await;
        let root = &work.0;

        std::fs::write(root.join("a.txt"), "a\n").unwrap();
        let status = get_status(root).await.unwrap();
        assert_eq!(status.current_branch.as_deref(), Some("main"));
        assert_eq!(status.files, vec![FileStatus { path: "a.txt".into(), status: "untracked", staged: false }]);

        stage(root, &["a.txt".into()]).await.unwrap();
        assert!(get_status(root).await.unwrap().files[0].staged);
        assert!(get_diff(root, None, true).await.unwrap().contains("+a"));
        unstage(root, &["a.txt".into()]).await.unwrap();
        assert!(!get_status(root).await.unwrap().files[0].staged);

        stage(root, &["a.txt".into()]).await.unwrap();
        let trailers = Trailers { task_id: Some("TASK-1".into()), ..Default::default() };
        let (hash, summary) = commit(root, "add a", &trailers).await.unwrap();
        assert!(hash.len() >= 7 && hash != "unknown");
        assert!(summary.contains("add a"), "{summary}");

        let (commits, more) = log_paginated(root, 0, 1, None).await;
        assert!(more);
        assert_eq!(commits[0].message, "add a");
        let (page2, more) = log_paginated(root, 1, 5, None).await;
        assert!(!more);
        assert_eq!(page2[0].message, "initial commit");

        assert_eq!(switch_branch(root, "feature/x", true).await.unwrap(), "feature/x");
        let branches = list_branches(root).await.unwrap();
        assert!(branches.iter().any(|b| b.name == "feature/x" && b.current));
        assert!(branches.iter().any(|b| b.name == "main" && !b.current));
        assert!(matches!(switch_branch(root, "does-not-exist", false).await, Err(GitError::Command { .. })));
        assert_eq!(rev_parse_head(root).await.len(), 40);
    }

    #[tokio::test]
    async fn push_fetch_pull_against_a_local_bare_remote() {
        let remote = TempDir::new("conflux-git-remote");
        git(&["init", "--bare"], &remote.0).await;
        let work = repo_with_commit("conflux-git-work").await;
        git(&["remote", "add", "origin", &remote.0.to_string_lossy()], &work.0).await;

        // No upstream yet: a plain push fails with git's explanation.
        assert!(matches!(push(&work.0, None, false).await, Err(GitError::Command { .. })));
        assert!(push(&work.0, Some("main"), true).await.is_ok());
        assert!(list_branches(&remote.0).await.unwrap().iter().any(|b| b.name == "main"));

        // A second clone pushes a commit the first does not have yet.
        let other = TempDir::new("conflux-git-other");
        git(&["init", "-b", "main"], &other.0).await;
        git(&["config", "user.name", "Other"], &other.0).await;
        git(&["config", "user.email", "o@conflux.dev"], &other.0).await;
        git(&["config", "commit.gpgsign", "false"], &other.0).await;
        git(&["remote", "add", "origin", &remote.0.to_string_lossy()], &other.0).await;
        git(&["fetch", "origin"], &other.0).await;
        git(&["checkout", "-B", "main", "origin/main"], &other.0).await;
        std::fs::write(other.0.join("from-other.txt"), "x").unwrap();
        git(&["add", "from-other.txt"], &other.0).await;
        git(&["commit", "-m", "from other"], &other.0).await;
        git(&["push", "origin", "main"], &other.0).await;

        fetch(&work.0, "origin").await.unwrap();
        assert!(get_status(&work.0).await.unwrap().behind > 0);
        assert!(!pull(&work.0).await.unwrap().is_empty());
        assert_eq!(get_status(&work.0).await.unwrap().behind, 0);
    }

    #[tokio::test]
    async fn init_and_clone_from_a_local_repository() {
        let dir = TempDir::new("conflux-git-init");
        init(&dir.0).await.unwrap();
        assert!(dir.0.join(".git").exists());
        assert!(get_status(&dir.0).await.unwrap().is_git_repo);

        let source = repo_with_commit("conflux-git-src").await;
        let parent = TempDir::new("conflux-git-parent");
        let url = format!("file:///{}", source.0.to_string_lossy().replace('\\', "/").trim_start_matches('/'));
        let dest = parent.0.join("cloned");
        clone(&url, &dest, &parent.0).await.unwrap();
        assert!(dest.join("README.md").exists());
    }
}
