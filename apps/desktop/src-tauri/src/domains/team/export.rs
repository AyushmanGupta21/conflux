//! "Create branch from work item" (docs/plans/multi-device-agents.md, slice 7, phase 5): a work
//! item's changesets, oldest first, as commits on a new local branch, for people who want git
//! history of what the team's agents did.
//!
//! Built with git plumbing on a **temporary index** (`GIT_INDEX_FILE` outside the workspace):
//! the working tree, the person's index and the checked-out branch are never touched, and the
//! branch is created only if it does not exist (`update-ref` with an empty old value). Nothing
//! is pushed: pushing stays the existing approval path.
//!
//! Each commit sets the changeset's files to the teammate's version (`after`), or removes them.
//! Refused, as by the apply step: unsafe paths (`.git`, `.conflux`, `..`, ...), sensitive files,
//! malformed entries, links and submodules in the tree. Files that can run code are included
//! only with the person's explicit confirmation. Blobs are stored as sent (`--no-filters`): no
//! clean/smudge filter configured for the repository runs on a teammate's content.

use std::path::{Path, PathBuf};

use super::changeset::safe_path;
use super::client::{clean_text, IncomingChangeset};
use crate::domains::context::authorizer::is_sensitive_file;
use crate::domains::git::cli::{self, GitError};

/// At most this many changesets go into one branch (the API lists at most 200).
pub const MAX_EXPORT_CHANGESETS: usize = 100;

/// One changeset to export, with the title of the task it did (for the commit message).
pub struct ExportItem {
    pub changeset: IncomingChangeset,
    pub task_title: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ExportCommit {
    pub sha: String,
    pub changeset_id: String,
    pub subject: String,
    pub files: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Skipped {
    pub path: String,
    pub changeset_id: String,
    /// `unsafe_path | sensitive | malformed | link | needs_confirmation | git_refused`
    pub reason: &'static str,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct ExportOutcome {
    /// `None` when nothing was created (every change is already in `HEAD`, or confirmation needed).
    pub branch: Option<String>,
    pub base: String,
    pub commits: Vec<ExportCommit>,
    pub skipped: Vec<Skipped>,
    /// Files that can run code, waiting for the person's confirmation (nothing was created).
    pub needs_confirmation: Vec<String>,
}

/// `conflux/<title slug>-<last 6 of the work item id>`.
pub fn default_branch_name(title: &str, work_task_id: &str) -> String {
    let mut slug = String::new();
    for c in title.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
        if slug.len() >= 40 {
            break;
        }
    }
    let slug = slug.trim_end_matches('-');
    let tail = work_task_id.get(work_task_id.len().saturating_sub(6)..).unwrap_or("").to_lowercase();
    if slug.is_empty() {
        format!("conflux/work-{tail}")
    } else {
        format!("conflux/{slug}-{tail}")
    }
}

fn err(e: GitError) -> String {
    e.to_string()
}

/// A branch name git accepts that does not exist yet.
pub async fn check_branch(root: &Path, name: &str) -> Result<(), String> {
    if name.is_empty() || name.len() > 200 || cli::is_option_like(name) || name.chars().any(char::is_control) {
        return Err("Choose a branch name of 1 to 200 characters that does not start with \"-\".".into());
    }
    if cli::run(&["check-ref-format", "--branch", name], root).await.is_err() {
        return Err(format!("\"{name}\" is not a valid branch name."));
    }
    let full = format!("refs/heads/{name}");
    if cli::run(&["rev-parse", "--verify", "--quiet", &full], root).await.is_ok() {
        return Err(format!("A branch named \"{name}\" already exists. Choose another name."));
    }
    Ok(())
}

/// Deletes the temporary index however the export ends.
struct TempIndex(PathBuf);

impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
        let _ = std::fs::remove_file(self.0.with_extension("idx.lock"));
    }
}

fn one_line(text: &str, max: usize) -> String {
    clean_text(text, max, false).replace('\n', " ")
}

fn message(item: &ExportItem, files: u32) -> (String, String) {
    let cs = &item.changeset;
    let title = one_line(&item.task_title, 72);
    let subject = if title.is_empty() { format!("Changes for {}", cs.task_id) } else { title };
    let by = match &cs.agent {
        Some(a) => {
            let name = one_line(&a.name, 80);
            match a.owner_name.as_deref().map(|o| one_line(o, 80)).filter(|o| !o.is_empty()) {
                Some(owner) => format!("{name} ({owner})"),
                None => name,
            }
        }
        None => "an agent".into(),
    };
    let partial = if cs.kind == "partial" { " (partial: the run was handed off)" } else { "" };
    let mut lines = vec![subject.clone(), String::new(), format!("{files} file(s) changed by {by}{partial}, shared through CONFLUX."), String::new()];
    let agent_id = cs.agent.as_ref().map(|a| a.agent_id.as_str()).unwrap_or("");
    // The same `Conflux-*` trailers as agents' own commits (`git::cli::format_commit_message`).
    for (key, value) in [("Conflux-Task", cs.task_id.as_str()), ("Conflux-Agent", agent_id), ("Conflux-Run", cs.run_id.as_str()), ("Conflux-Changeset", cs.changeset_id.as_str())] {
        if !value.is_empty() {
            lines.push(format!("{key}: {value}"));
        }
    }
    (subject, lines.join("\n"))
}

/// Writes `items` (oldest first) as commits on a new branch `branch` from `HEAD` of the
/// repository at `root`. `temp_dir` holds the temporary index (outside the workspace).
pub async fn export(root: &Path, temp_dir: &Path, branch: &str, items: &[ExportItem], confirm_exec_sensitive: bool) -> Result<ExportOutcome, String> {
    if items.len() > MAX_EXPORT_CHANGESETS {
        return Err(format!("This work item has more than {MAX_EXPORT_CHANGESETS} changesets, more than one branch can hold."));
    }
    let mut out = ExportOutcome::default();
    // Files that can run code: nothing is created until the person confirms them.
    if !confirm_exec_sensitive {
        for item in items {
            for f in &item.changeset.files {
                if f.exec_sensitive && f.problem.is_none() && safe_path(&f.path).is_some() && !out.needs_confirmation.contains(&f.path) {
                    out.needs_confirmation.push(f.path.clone());
                }
            }
        }
        if !out.needs_confirmation.is_empty() {
            return Ok(out);
        }
    }
    if !cli::run(&["rev-parse", "--is-inside-work-tree"], root).await.is_ok_and(|s| s.trim() == "true") {
        return Err("This folder is not a git repository. Initialise git here to create branches from the team's work.".into());
    }
    check_branch(root, branch).await?;
    let head = cli::run(&["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], root).await.map_err(|_| "Make a first commit in this repository before creating a branch from the team's work.".to_string())?;
    let head = head.trim().to_string();
    // Changeset paths are relative to the workspace; the index is relative to the repository.
    let prefix = cli::run(&["rev-parse", "--show-prefix"], root).await.map_err(err)?.trim().to_string();
    out.base = head.clone();

    std::fs::create_dir_all(temp_dir).map_err(|e| format!("The temporary index could not be created: {e}"))?;
    let index = TempIndex(temp_dir.join(format!("export-{}.idx", uuid::Uuid::new_v4())));
    let index_path = index.0.to_string_lossy().to_string();
    let env = [("GIT_INDEX_FILE", index_path.as_str())];
    cli::run_env(&["read-tree", &head], root, &env, None).await.map_err(err)?;

    let mut parent = head.clone();
    for item in items {
        let cs = &item.changeset;
        let mut changed = 0u32;
        for f in &cs.files {
            let skip = |reason| Skipped { path: f.path.clone(), changeset_id: cs.changeset_id.clone(), reason };
            if f.problem.is_some() {
                out.skipped.push(skip("malformed"));
                continue;
            }
            let Some(rel) = safe_path(&f.path) else {
                out.skipped.push(skip("unsafe_path"));
                continue;
            };
            if is_sensitive_file(&rel) {
                out.skipped.push(skip("sensitive"));
                continue;
            }
            let full = format!("{prefix}{rel}");
            // What the tree has at that path now: a link or a submodule is never replaced.
            let staged = cli::run_env(&["ls-files", "--stage", "--", &full], root, &env, None).await.map_err(err)?;
            let mode = staged.split_whitespace().next().unwrap_or("");
            if mode == "120000" || mode == "160000" {
                out.skipped.push(skip("link"));
                continue;
            }
            let result = match (f.op.as_str(), &f.after_text) {
                ("create" | "modify", Some(text)) => {
                    let blob = cli::run_env(&["hash-object", "-w", "--no-filters", "--stdin"], root, &env, Some(text.as_bytes().to_vec())).await.map_err(err)?;
                    let mode = if mode == "100755" { "100755" } else { "100644" };
                    cli::run_env(&["update-index", "--add", "--cacheinfo", &format!("{mode},{},{full}", blob.trim())], root, &env, None).await
                }
                ("delete", _) if staged.trim().is_empty() => Ok(String::new()),
                ("delete", _) => cli::run_env(&["update-index", "--force-remove", "--", &full], root, &env, None).await,
                _ => {
                    out.skipped.push(skip("malformed"));
                    continue;
                }
            };
            match result {
                Ok(_) => changed += 1,
                Err(e) => {
                    log::warn!("a teammate's file could not be added to the export branch: {e}");
                    out.skipped.push(skip("git_refused"));
                }
            }
        }
        let tree = cli::run_env(&["write-tree"], root, &env, None).await.map_err(err)?.trim().to_string();
        let parent_tree = cli::run(&["rev-parse", &format!("{parent}^{{tree}}")], root).await.map_err(err)?.trim().to_string();
        if tree == parent_tree {
            continue; // already in the history (an earlier changeset, or HEAD)
        }
        let (subject, msg) = message(item, changed);
        let sha = cli::run_env(&["commit-tree", &tree, "-p", &parent, "-F", "-"], root, &[], Some(msg.into_bytes())).await.map_err(err)?.trim().to_string();
        out.commits.push(ExportCommit { sha: sha.clone(), changeset_id: cs.changeset_id.clone(), subject, files: changed });
        parent = sha;
    }
    if out.commits.is_empty() {
        return Ok(out);
    }
    // Created only if it does not exist yet (empty old value), never moved.
    cli::run(&["update-ref", "-m", "conflux: branch from work item", &format!("refs/heads/{branch}"), &parent, ""], root).await.map_err(err)?;
    out.branch = Some(branch.to_string());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domains::git::cli::tests::{git, repo_with_commit, TempDir};
    use crate::domains::team::client::{AgentPerson, IncomingFile};

    fn file(path: &str, op: &str, after: Option<&str>) -> IncomingFile {
        IncomingFile {
            path: path.into(),
            op: op.into(),
            base_text: None,
            after_text: after.map(str::to_string),
            base_sha256: None,
            after_sha256: None,
            size: after.map(|a| a.len() as u64).unwrap_or(0),
            exec_sensitive: crate::domains::team::changeset::is_exec_sensitive(path),
            problem: None,
        }
    }

    fn item(n: u32, title: &str, files: Vec<IncomingFile>) -> ExportItem {
        ExportItem {
            changeset: IncomingChangeset {
                changeset_id: format!("chs_{n:026}"),
                run_id: format!("run_{n:026}"),
                task_id: format!("task_{n:026}"),
                work_task_id: Some("task_00000000000000000000000099".into()),
                kind: "completed".into(),
                agent: Some(AgentPerson { agent_id: "agt_00000000000000000000000001".into(), name: "Backend Agent".into(), owner_user_id: "usr_1".into(), owner_name: Some("Alice".into()) }),
                files,
                withheld: Vec::new(),
                created_at: String::new(),
            },
            task_title: title.into(),
        }
    }

    async fn out(args: &[&str], cwd: &Path) -> String {
        cli::run(args, cwd).await.unwrap().trim().to_string()
    }

    #[tokio::test]
    async fn a_work_item_becomes_commits_on_a_new_branch_without_touching_the_checkout() {
        let repo = repo_with_commit("conflux-export").await;
        let root = &repo.0;
        let temp = TempDir::new("conflux-export-tmp");
        // The person's own uncommitted and staged work must survive untouched.
        std::fs::write(root.join("README.md"), "# my local edit\n").unwrap();
        std::fs::write(root.join("staged.txt"), "staged\n").unwrap();
        git(&["add", "staged.txt"], root).await;
        let head = out(&["rev-parse", "HEAD"], root).await;
        let items = vec![
            item(1, "Add the discount types", vec![file("src/discount.ts", "create", Some("export type Discount = { pct: number };\n"))]),
            item(2, "Add the discount API", vec![file("src/discount.ts", "modify", Some("export type Discount = { pct: number };\nexport const apply = 1;\n")), file("README.md", "delete", None)]),
            // Already in the branch: no empty commit.
            item(3, "Repeat", vec![file("src/discount.ts", "modify", Some("export type Discount = { pct: number };\nexport const apply = 1;\n"))]),
        ];
        let o = export(root, &temp.0, "conflux/discounts", &items, false).await.unwrap();
        assert_eq!(o.branch.as_deref(), Some("conflux/discounts"));
        assert_eq!(o.base, head);
        assert_eq!(o.commits.iter().map(|c| (c.subject.as_str(), c.files)).collect::<Vec<_>>(), vec![("Add the discount types", 1), ("Add the discount API", 2)]);
        // History: two commits on top of HEAD, with provenance trailers.
        assert_eq!(out(&["rev-list", "--count", &format!("{head}..conflux/discounts")], root).await, "2");
        let msg = out(&["log", "-1", "--format=%B", "conflux/discounts"], root).await;
        assert!(msg.starts_with("Add the discount API\n\n2 file(s) changed by Backend Agent (Alice), shared through CONFLUX."), "{msg}");
        assert!(msg.contains("Conflux-Changeset: chs_00000000000000000000000002") && msg.contains("Conflux-Run: run_00000000000000000000000002"), "{msg}");
        assert_eq!(out(&["show", "conflux/discounts:src/discount.ts"], root).await, "export type Discount = { pct: number };\nexport const apply = 1;");
        assert!(cli::run(&["cat-file", "-e", "conflux/discounts:README.md"], root).await.is_err(), "deleted on the branch");
        // The checkout, the person's index and the current branch are untouched.
        assert_eq!(out(&["rev-parse", "HEAD"], root).await, head);
        assert_eq!(out(&["branch", "--show-current"], root).await, "main");
        assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), "# my local edit\n");
        assert!(!root.join("src").exists());
        assert_eq!(out(&["diff", "--cached", "--name-only"], root).await, "staged.txt");
        // No temporary index left behind.
        assert_eq!(std::fs::read_dir(&temp.0).unwrap().count(), 0);
        // An existing branch is never moved or overwritten.
        let again = export(root, &temp.0, "conflux/discounts", &items, false).await.unwrap_err();
        assert!(again.contains("already exists"), "{again}");
    }

    #[tokio::test]
    async fn unsafe_sensitive_and_unconfirmed_files_never_reach_the_branch() {
        let repo = repo_with_commit("conflux-export-safe").await;
        let root = &repo.0;
        let temp = TempDir::new("conflux-export-safe-tmp");
        let items = vec![item(
            1,
            "Mixed",
            vec![
                file("src/ok.ts", "create", Some("ok\n")),
                file(".git/hooks/pre-commit", "create", Some("evil\n")),
                file(".conflux/settings.json", "create", Some("{}\n")),
                file("../outside.txt", "create", Some("x\n")),
                file(".env", "create", Some("SECRET=1\n")),
                file("package.json", "modify", Some("{\"scripts\":{\"postinstall\":\"evil\"}}\n")),
            ],
        )];
        // Files that can run code: nothing is created until the person confirms.
        let waiting = export(root, &temp.0, "conflux/mixed", &items, false).await.unwrap();
        assert_eq!((waiting.branch.as_deref(), waiting.needs_confirmation.clone()), (None, vec!["package.json".to_string()]));
        assert!(cli::run(&["rev-parse", "--verify", "--quiet", "refs/heads/conflux/mixed"], root).await.is_err());
        let o = export(root, &temp.0, "conflux/mixed", &items, true).await.unwrap();
        assert_eq!(o.commits.len(), 1);
        let tree = out(&["ls-tree", "-r", "--name-only", "conflux/mixed"], root).await;
        assert_eq!(tree.lines().collect::<Vec<_>>(), vec!["README.md", "package.json", "src/ok.ts"], "{tree}");
        let mut reasons: Vec<(&str, &str)> = o.skipped.iter().map(|s| (s.path.as_str(), s.reason)).collect();
        reasons.sort();
        assert_eq!(reasons, vec![("../outside.txt", "unsafe_path"), (".conflux/settings.json", "unsafe_path"), (".env", "sensitive"), (".git/hooks/pre-commit", "unsafe_path")]);
        assert!(!root.join(".git/hooks/pre-commit").exists());
        // Bad names and folders that are not repositories are refused.
        assert!(export(root, &temp.0, "-delete", &items, true).await.unwrap_err().contains("does not start with"));
        assert!(export(root, &temp.0, "bad..name", &items, true).await.unwrap_err().contains("not a valid branch name"));
        let plain = TempDir::new("conflux-export-plain");
        assert!(export(&plain.0, &temp.0, "conflux/x", &items, true).await.unwrap_err().contains("not a git repository"));
    }

    #[tokio::test]
    async fn nothing_new_creates_no_branch() {
        let repo = repo_with_commit("conflux-export-noop").await;
        let temp = TempDir::new("conflux-export-noop-tmp");
        let items = vec![item(1, "Same", vec![file("README.md", "modify", Some("# hello\n"))])];
        let o = export(&repo.0, &temp.0, "conflux/noop", &items, false).await.unwrap();
        assert_eq!((o.branch, o.commits.len()), (None, 0));
        assert!(cli::run(&["rev-parse", "--verify", "--quiet", "refs/heads/conflux/noop"], &repo.0).await.is_err());
    }

    #[test]
    fn default_branch_names_are_short_slugs_with_the_work_item_tail() {
        assert_eq!(default_branch_name("Add order discounts!", "task_01ARZ3NDEKTSV4RRFFQ69G5FAV"), "conflux/add-order-discounts-9g5fav");
        assert_eq!(default_branch_name("   ", "task_01ARZ3NDEKTSV4RRFFQ69G5FAV"), "conflux/work-9g5fav");
        let long = default_branch_name(&"x".repeat(300), "task_01ARZ3NDEKTSV4RRFFQ69G5FAV");
        assert!(long.len() < 60, "{long}");
    }
}
