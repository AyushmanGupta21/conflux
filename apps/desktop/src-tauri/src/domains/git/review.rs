//! Local review workflow (port of `git/checksService.ts`, `branchProtectionService.ts`,
//! `pushApprovalService.ts`, `pullRequestService.ts`, `reviewCommentService.ts`).
//! Everything is scoped by workspace id; rows live in the `git_*` tables (migration 0010).

use std::path::Path;

use rusqlite::{params, OptionalExtension, Row};
use serde::Serialize;
use serde_json::Value;

use super::cli;
use crate::db::{now_ms, Db};

type Result<T> = rusqlite::Result<T>;

fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::new_v4())
}

// ================================================================== checks

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CheckRun {
    pub check_id: String,
    pub workspace_id: String,
    pub commit_sha: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_id: Option<String>,
    pub name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conclusion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_evidence_id: Option<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
}

fn row_to_check(r: &Row<'_>) -> Result<CheckRun> {
    Ok(CheckRun {
        check_id: r.get("check_id")?,
        workspace_id: r.get("workspace_id")?,
        commit_sha: r.get("commit_sha")?,
        pr_id: r.get("pr_id")?,
        name: r.get("name")?,
        status: r.get("status")?,
        conclusion: r.get("conclusion")?,
        details_url: r.get("details_url")?,
        duration_ms: r.get("duration_ms")?,
        verification_evidence_id: r.get("verification_evidence_id")?,
        created_at: r.get("created_at")?,
        completed_at: r.get("completed_at")?,
    })
}

#[derive(Debug, Clone, Default)]
pub struct RecordCheck {
    pub commit_sha: String,
    pub name: String,
    pub status: String,
    pub conclusion: Option<String>,
    pub details_url: Option<String>,
    pub duration_ms: Option<f64>,
    pub verification_evidence_id: Option<String>,
    pub pr_id: Option<String>,
}

/// Records a check (typecheck, lint, test, build) or updates the one with the same commit + name.
pub fn record_check(db: &Db, workspace_id: &str, p: &RecordCheck) -> Result<CheckRun> {
    let now = now_ms();
    let terminal = matches!(p.status.as_str(), "success" | "failure" | "skipped");
    let conclusion = p.conclusion.clone().unwrap_or_else(|| if p.status == "success" { "neutral".into() } else { p.status.clone() });
    db.tx(|tx| {
        let existing = tx
            .query_row(
                "SELECT * FROM git_checks WHERE workspace_id = ?1 AND commit_sha = ?2 AND name = ?3 LIMIT 1",
                params![workspace_id, p.commit_sha, p.name],
                row_to_check,
            )
            .optional()?;
        let check_id = match existing {
            Some(e) => {
                tx.execute(
                    "UPDATE git_checks SET status = ?1, conclusion = ?2, details_url = ?3, duration_ms = ?4,
                       verification_evidence_id = ?5, pr_id = ?6, completed_at = ?7 WHERE check_id = ?8",
                    params![
                        p.status,
                        conclusion,
                        p.details_url.clone().or(e.details_url),
                        p.duration_ms.or(e.duration_ms),
                        p.verification_evidence_id.clone().or(e.verification_evidence_id),
                        p.pr_id.clone().or(e.pr_id),
                        if terminal { Some(now) } else { e.completed_at },
                        e.check_id
                    ],
                )?;
                e.check_id
            }
            None => {
                let check_id = new_id("check");
                tx.execute(
                    "INSERT INTO git_checks (check_id, workspace_id, commit_sha, pr_id, name, status, conclusion, details_url,
                       duration_ms, verification_evidence_id, created_at, completed_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![
                        check_id,
                        workspace_id,
                        p.commit_sha,
                        p.pr_id,
                        p.name,
                        p.status,
                        conclusion,
                        p.details_url,
                        p.duration_ms,
                        p.verification_evidence_id,
                        now,
                        terminal.then_some(now)
                    ],
                )?;
                check_id
            }
        };
        tx.query_row("SELECT * FROM git_checks WHERE check_id = ?1", [&check_id], row_to_check)
    })
}

pub fn list_checks(db: &Db, workspace_id: &str, commit_sha: &str) -> Result<Vec<CheckRun>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM git_checks WHERE workspace_id = ?1 AND commit_sha = ?2 ORDER BY created_at DESC, rowid DESC")?;
        let rows = stmt.query_map(params![workspace_id, commit_sha], row_to_check)?.collect();
        rows
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct CheckSummary {
    pub all_passed: bool,
    pub total: usize,
    pub passed: usize,
    pub failed: usize,
    pub pending: usize,
    pub checks: Vec<CheckRun>,
}

pub fn check_summary(db: &Db, workspace_id: &str, commit_sha: &str) -> Result<CheckSummary> {
    let checks = list_checks(db, workspace_id, commit_sha)?;
    let count = |s: &str| checks.iter().filter(|c| c.status == s).count();
    let (passed, failed, pending) = (count("success"), count("failure"), count("pending"));
    Ok(CheckSummary { all_passed: !checks.is_empty() && failed == 0 && pending == 0, total: checks.len(), passed, failed, pending, checks })
}

// ================================================================== branch protection

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProtectionRule {
    pub rule_id: String,
    pub workspace_id: String,
    pub branch_pattern: String,
    pub require_pull_request: bool,
    pub require_approvals: i64,
    pub require_passing_checks: bool,
    pub block_force_push: bool,
    pub enforce_admins: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

fn row_to_rule(r: &Row<'_>) -> Result<ProtectionRule> {
    Ok(ProtectionRule {
        rule_id: r.get("rule_id")?,
        workspace_id: r.get("workspace_id")?,
        branch_pattern: r.get("branch_pattern")?,
        require_pull_request: r.get::<_, i64>("require_pull_request")? != 0,
        require_approvals: r.get("require_approvals")?,
        require_passing_checks: r.get::<_, i64>("require_passing_checks")? != 0,
        block_force_push: r.get::<_, i64>("block_force_push")? != 0,
        enforce_admins: r.get::<_, i64>("enforce_admins")? != 0,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

/// `main` matches exactly; `*`/`**` match everything; otherwise `*` is a wildcard.
/// (Like the TS original, the remaining characters are matched as a regex after escaping
/// `.+^${}()|[]\`; an invalid pattern never matches.)
pub fn matches_branch_pattern(pattern: &str, branch: &str) -> bool {
    if pattern == branch || pattern == "*" || pattern == "**" {
        return true;
    }
    let mut source = String::from("^");
    for ch in pattern.chars() {
        match ch {
            '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\' => {
                source.push('\\');
                source.push(ch);
            }
            '*' => source.push_str(".*"),
            _ => source.push(ch),
        }
    }
    source.push('$');
    regex::Regex::new(&source).map(|re| re.is_match(branch)).unwrap_or(false)
}

#[derive(Debug, Clone)]
pub struct RuleInput {
    pub branch_pattern: String,
    pub require_pull_request: bool,
    pub require_approvals: i64,
    pub require_passing_checks: bool,
    pub block_force_push: bool,
    pub enforce_admins: bool,
}

pub fn set_rule(db: &Db, workspace_id: &str, p: &RuleInput) -> Result<ProtectionRule> {
    let now = now_ms();
    db.tx(|tx| {
        let existing: Option<String> = tx
            .query_row(
                "SELECT rule_id FROM git_branch_protections WHERE workspace_id = ?1 AND branch_pattern = ?2 LIMIT 1",
                params![workspace_id, p.branch_pattern],
                |r| r.get(0),
            )
            .optional()?;
        let flags = (p.require_pull_request as i64, p.require_approvals, p.require_passing_checks as i64, p.block_force_push as i64, p.enforce_admins as i64);
        let rule_id = match existing {
            Some(rule_id) => {
                tx.execute(
                    "UPDATE git_branch_protections SET require_pull_request = ?1, require_approvals = ?2, require_passing_checks = ?3,
                       block_force_push = ?4, enforce_admins = ?5, updated_at = ?6 WHERE rule_id = ?7",
                    params![flags.0, flags.1, flags.2, flags.3, flags.4, now, rule_id],
                )?;
                rule_id
            }
            None => {
                let rule_id = new_id("rule");
                tx.execute(
                    "INSERT INTO git_branch_protections (rule_id, workspace_id, branch_pattern, require_pull_request, require_approvals,
                       require_passing_checks, block_force_push, enforce_admins, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
                    params![rule_id, workspace_id, p.branch_pattern, flags.0, flags.1, flags.2, flags.3, flags.4, now],
                )?;
                rule_id
            }
        };
        tx.query_row("SELECT * FROM git_branch_protections WHERE rule_id = ?1", [&rule_id], row_to_rule)
    })
}

pub fn get_rules(db: &Db, workspace_id: &str) -> Result<Vec<ProtectionRule>> {
    db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM git_branch_protections WHERE workspace_id = ?1 ORDER BY rowid")?;
        let rows = stmt.query_map([workspace_id], row_to_rule)?.collect();
        rows
    })
}

pub fn matched_rule(db: &Db, workspace_id: &str, branch: &str) -> Result<Option<ProtectionRule>> {
    Ok(get_rules(db, workspace_id)?.into_iter().find(|r| matches_branch_pattern(&r.branch_pattern, branch)))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProtectionEvaluation {
    pub allowed: bool,
    pub reasons: Vec<String>,
    pub matched_rule: Option<ProtectionRule>,
}

#[derive(Debug, Clone, Default)]
pub struct PushOptions<'a> {
    pub is_force: bool,
    pub bypass_protection: bool,
    pub commit_sha: Option<&'a str>,
}

pub fn evaluate_push(db: &Db, workspace_id: &str, branch: &str, o: &PushOptions<'_>) -> Result<ProtectionEvaluation> {
    let Some(rule) = matched_rule(db, workspace_id, branch)? else {
        return Ok(ProtectionEvaluation { allowed: true, reasons: vec![], matched_rule: None });
    };
    if o.bypass_protection && !rule.enforce_admins {
        return Ok(ProtectionEvaluation { allowed: true, reasons: vec![], matched_rule: Some(rule) });
    }
    let mut reasons = Vec::new();
    if o.is_force && rule.block_force_push {
        reasons.push(format!("Force push to protected branch '{branch}' is disallowed by branch protection policy."));
    }
    if rule.require_pull_request {
        reasons.push(format!("Direct push to protected branch '{branch}' is disallowed. Changes must be submitted via a Pull Request."));
    }
    if let Some(sha) = o.commit_sha.filter(|s| rule.require_passing_checks && !s.is_empty()) {
        let s = check_summary(db, workspace_id, sha)?;
        if !s.all_passed {
            reasons.push(format!(
                "Protected branch '{branch}' requires all checks to pass before pushing ({}/{} passed).",
                s.passed, s.total
            ));
        }
    }
    Ok(ProtectionEvaluation { allowed: reasons.is_empty(), reasons, matched_rule: Some(rule) })
}

pub fn evaluate_merge(db: &Db, workspace_id: &str, pr_id: &str) -> Result<ProtectionEvaluation> {
    let Some(pr) = get_pull_request(db, workspace_id, pr_id)? else {
        return Ok(ProtectionEvaluation { allowed: false, reasons: vec!["Pull request does not exist.".into()], matched_rule: None });
    };
    let Some(rule) = matched_rule(db, workspace_id, &pr.target_branch)? else {
        return Ok(ProtectionEvaluation { allowed: true, reasons: vec![], matched_rule: None });
    };
    let mut reasons = Vec::new();
    if pr.is_draft {
        reasons.push("Draft pull requests cannot be merged.".to_string());
    }
    if pr.status == "closed" || pr.status == "merged" {
        reasons.push(format!("Pull request is already {}.", pr.status));
    }
    Ok(ProtectionEvaluation { allowed: reasons.is_empty(), reasons, matched_rule: Some(rule) })
}

// ================================================================== push approvals

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PushApproval {
    pub push_approval_id: String,
    pub workspace_id: String,
    pub branch: String,
    pub remote: String,
    pub commit_sha: String,
    pub requester_id: String,
    pub requester_type: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approver_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notes: Option<String>,
    pub requested_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<i64>,
}

fn row_to_approval(r: &Row<'_>) -> Result<PushApproval> {
    Ok(PushApproval {
        push_approval_id: r.get("push_approval_id")?,
        workspace_id: r.get("workspace_id")?,
        branch: r.get("branch")?,
        remote: r.get("remote")?,
        commit_sha: r.get("commit_sha")?,
        requester_id: r.get("requester_id")?,
        requester_type: r.get("requester_type")?,
        status: r.get("status")?,
        approver_id: r.get("approver_id")?,
        notes: r.get("notes")?,
        requested_at: r.get("requested_at")?,
        decided_at: r.get("decided_at")?,
    })
}

#[derive(Debug, Clone)]
pub struct ApprovalRequest {
    pub branch: String,
    pub remote: String,
    pub commit_sha: String,
    pub requester_id: String,
    pub requester_type: String,
    pub notes: Option<String>,
}

/// Creates a pending approval, or returns the pending one for the same branch + commit.
pub fn request_approval(db: &Db, workspace_id: &str, p: &ApprovalRequest) -> Result<PushApproval> {
    db.tx(|tx| {
        let existing = tx
            .query_row(
                "SELECT * FROM git_push_approvals WHERE workspace_id = ?1 AND branch = ?2 AND commit_sha = ?3 AND status = 'pending' LIMIT 1",
                params![workspace_id, p.branch, p.commit_sha],
                row_to_approval,
            )
            .optional()?;
        if let Some(e) = existing {
            return Ok(e);
        }
        let id = new_id("push-appr");
        tx.execute(
            "INSERT INTO git_push_approvals (push_approval_id, workspace_id, branch, remote, commit_sha, requester_id, requester_type,
               status, approver_id, notes, requested_at, decided_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', NULL, ?8, ?9, NULL)",
            params![id, workspace_id, p.branch, p.remote, p.commit_sha, p.requester_id, p.requester_type, p.notes, now_ms()],
        )?;
        tx.query_row("SELECT * FROM git_push_approvals WHERE push_approval_id = ?1", [&id], row_to_approval)
    })
}

/// Approves or rejects (`status` = "approved" | "rejected"). `None` when the id is unknown here.
pub fn decide_approval(db: &Db, workspace_id: &str, id: &str, status: &str, approver_id: &str, notes: Option<&str>) -> Result<Option<PushApproval>> {
    db.tx(|tx| {
        tx.execute(
            "UPDATE git_push_approvals SET status = ?1, approver_id = ?2, notes = ?3, decided_at = ?4
             WHERE workspace_id = ?5 AND push_approval_id = ?6",
            params![status, approver_id, notes, now_ms(), workspace_id, id],
        )?;
        tx.query_row(
            "SELECT * FROM git_push_approvals WHERE workspace_id = ?1 AND push_approval_id = ?2",
            params![workspace_id, id],
            row_to_approval,
        )
        .optional()
    })
}

pub fn list_approvals(db: &Db, workspace_id: &str, status: Option<&str>, branch: Option<&str>) -> Result<Vec<PushApproval>> {
    let all: Vec<PushApproval> = db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM git_push_approvals WHERE workspace_id = ?1 ORDER BY requested_at DESC, rowid DESC")?;
        let rows = stmt.query_map([workspace_id], row_to_approval)?.collect();
        rows
    })?;
    Ok(all
        .into_iter()
        .filter(|a| status.is_none_or(|s| s.is_empty() || a.status == s) && branch.is_none_or(|b| b.is_empty() || a.branch == b))
        .collect())
}

pub fn has_approved_push(db: &Db, workspace_id: &str, branch: &str, commit_sha: &str) -> Result<bool> {
    db.with(|c| {
        c.query_row(
            "SELECT 1 FROM git_push_approvals WHERE workspace_id = ?1 AND branch = ?2 AND commit_sha = ?3 AND status = 'approved' LIMIT 1",
            params![workspace_id, branch, commit_sha],
            |_| Ok(()),
        )
        .optional()
        .map(|r| r.is_some())
    })
}

#[derive(Debug, Clone, PartialEq)]
pub struct PushDecision {
    /// "pushed" (may proceed) | "approval_required".
    pub status: &'static str,
    pub approval_id: Option<String>,
    pub reason: Option<String>,
}

/// Human pushes proceed; agent pushes need an approved request for this exact branch + commit.
pub fn evaluate_push_approval(db: &Db, workspace_id: &str, branch: &str, commit_sha: &str, actor_type: &str, actor_id: &str) -> Result<PushDecision> {
    if actor_type != "agent" || has_approved_push(db, workspace_id, branch, commit_sha)? {
        return Ok(PushDecision { status: "pushed", approval_id: None, reason: None });
    }
    let approval = request_approval(
        db,
        workspace_id,
        &ApprovalRequest {
            branch: branch.into(),
            remote: "origin".into(),
            commit_sha: commit_sha.into(),
            requester_id: actor_id.into(),
            requester_type: "agent".into(),
            notes: Some(format!("Agent {actor_id} requested push to remote branch '{branch}'.")),
        },
    )?;
    Ok(PushDecision {
        status: "approval_required",
        approval_id: Some(approval.push_approval_id),
        reason: Some(format!("Push requires approval. Agent '{actor_id}' requested push to remote branch '{branch}'.")),
    })
}

// ================================================================== pull requests

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub pr_id: String,
    pub project_id: String,
    pub workspace_id: String,
    pub number: i64,
    pub title: String,
    pub description: String,
    pub source_branch: String,
    pub target_branch: String,
    pub status: String,
    pub is_draft: bool,
    pub author_type: String,
    pub author_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merge_commit_sha: Option<String>,
    pub metadata: Value,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub closed_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub merged_at: Option<i64>,
}

fn row_to_pr(r: &Row<'_>) -> Result<PullRequest> {
    let metadata_json: String = r.get("metadata_json")?;
    let metadata = serde_json::from_str::<Value>(&metadata_json).ok().filter(Value::is_object).unwrap_or_else(|| Value::Object(Default::default()));
    Ok(PullRequest {
        pr_id: r.get("pr_id")?,
        project_id: r.get("project_id")?,
        workspace_id: r.get("workspace_id")?,
        number: r.get("number")?,
        title: r.get("title")?,
        description: r.get("description")?,
        source_branch: r.get("source_branch")?,
        target_branch: r.get("target_branch")?,
        status: r.get("status")?,
        is_draft: r.get::<_, i64>("is_draft")? != 0,
        author_type: r.get("author_type")?,
        author_id: r.get("author_id")?,
        task_id: r.get("task_id")?,
        run_id: r.get("run_id")?,
        merge_commit_sha: r.get("merge_commit_sha")?,
        metadata,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        closed_at: r.get("closed_at")?,
        merged_at: r.get("merged_at")?,
    })
}

/// PR description synthesised from the commits between the branches and the task metadata.
pub async fn synthesize_description(git_root: Option<&Path>, source: &str, target: &str, task_id: Option<&str>, run_id: Option<&str>) -> String {
    let mut lines = vec![
        "## Summary of Changes".to_string(),
        format!("Proposed changes from branch `{source}` into `{target}`."),
        String::new(),
    ];
    // A branch name starting with "-" would be read as an option by `git log`.
    if let Some(root) = git_root.filter(|_| !cli::is_option_like(source) && !cli::is_option_like(target)) {
        let range = format!("{target}..{source}");
        if let Ok(out) = cli::run(&["log", &range, "--oneline", "-n", "10"], root).await {
            let commits = out.trim();
            if !commits.is_empty() {
                lines.extend(["### Commits Included:".to_string(), "```text".into(), commits.to_string(), "```".into(), String::new()]);
            }
        }
    }
    lines.push("## Provenance & Attribution".into());
    if let Some(t) = task_id.filter(|t| !t.is_empty()) {
        lines.push(format!("- **Task ID**: `{t}`"));
    }
    if let Some(r) = run_id.filter(|r| !r.is_empty()) {
        lines.push(format!("- **Agent Run ID**: `{r}`"));
    }
    lines.push("- **Generated By**: CONFLUX Git Maturity Subsystem".into());
    lines.join("\n")
}

#[derive(Debug, Clone)]
pub struct NewPullRequest {
    pub title: String,
    pub description: String,
    pub source_branch: String,
    pub target_branch: String,
    pub is_draft: bool,
    pub task_id: Option<String>,
    pub run_id: Option<String>,
    pub author_type: String,
    pub author_id: String,
}

/// Inserts a PR with the next sequential number for the workspace.
pub fn insert_pull_request(db: &Db, workspace_id: &str, project_id: &str, p: &NewPullRequest) -> Result<PullRequest> {
    let now = now_ms();
    db.tx(|tx| {
        let max: Option<i64> = tx.query_row("SELECT max(number) FROM git_pull_requests WHERE workspace_id = ?1", [workspace_id], |r| r.get(0))?;
        let id = new_id("pr");
        tx.execute(
            "INSERT INTO git_pull_requests (pr_id, project_id, workspace_id, number, title, description, source_branch, target_branch,
               status, is_draft, author_type, author_id, task_id, run_id, merge_commit_sha, metadata_json, created_at, updated_at,
               closed_at, merged_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, NULL, '{}', ?15, ?15, NULL, NULL)",
            params![
                id,
                project_id,
                workspace_id,
                max.unwrap_or(0) + 1,
                p.title,
                p.description,
                p.source_branch,
                p.target_branch,
                if p.is_draft { "draft" } else { "open" },
                p.is_draft as i64,
                p.author_type,
                p.author_id,
                p.task_id,
                p.run_id,
                now
            ],
        )?;
        tx.query_row("SELECT * FROM git_pull_requests WHERE pr_id = ?1", [&id], row_to_pr)
    })
}

pub fn list_pull_requests(db: &Db, workspace_id: &str, status: Option<&str>, branch: Option<&str>) -> Result<Vec<PullRequest>> {
    let all: Vec<PullRequest> = db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM git_pull_requests WHERE workspace_id = ?1 ORDER BY created_at DESC, rowid DESC")?;
        let rows = stmt.query_map([workspace_id], row_to_pr)?.collect();
        rows
    })?;
    Ok(all
        .into_iter()
        .filter(|p| {
            status.is_none_or(|s| s.is_empty() || p.status == s)
                && branch.is_none_or(|b| b.is_empty() || p.source_branch == b || p.target_branch == b)
        })
        .collect())
}

pub fn get_pull_request(db: &Db, workspace_id: &str, pr_id: &str) -> Result<Option<PullRequest>> {
    db.with(|c| c.query_row("SELECT * FROM git_pull_requests WHERE workspace_id = ?1 AND pr_id = ?2", params![workspace_id, pr_id], row_to_pr).optional())
}

#[derive(Debug, Clone, Default)]
pub struct PullRequestUpdate {
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: Option<String>,
    pub is_draft: Option<bool>,
}

/// `None` when the PR does not exist in this workspace.
pub fn update_pull_request(db: &Db, workspace_id: &str, pr_id: &str, u: &PullRequestUpdate) -> Result<Option<PullRequest>> {
    let Some(current) = get_pull_request(db, workspace_id, pr_id)? else { return Ok(None) };
    let now = now_ms();
    let closed_at = if u.status.as_deref() == Some("closed") { Some(now) } else { current.closed_at };
    db.with(|c| {
        c.execute(
            "UPDATE git_pull_requests SET title = ?1, description = ?2, status = ?3, is_draft = ?4, updated_at = ?5, closed_at = ?6
             WHERE workspace_id = ?7 AND pr_id = ?8",
            params![
                u.title.as_ref().unwrap_or(&current.title),
                u.description.as_ref().unwrap_or(&current.description),
                u.status.as_ref().unwrap_or(&current.status),
                u.is_draft.unwrap_or(current.is_draft) as i64,
                now,
                closed_at,
                workspace_id,
                pr_id
            ],
        )
    })?;
    get_pull_request(db, workspace_id, pr_id)
}

#[derive(Debug, Clone, PartialEq)]
pub struct MergeOutcome {
    pub success: bool,
    pub merge_commit_sha: Option<String>,
    pub message: String,
}

/// Merges after branch protection allows it. With a repository the merge happens in git
/// (`--squash` or `--no-ff`); without one only the record is updated.
pub async fn merge_pull_request(db: &Db, workspace_id: &str, pr_id: &str, merge_method: &str, git_root: Option<&Path>) -> Result<MergeOutcome> {
    let fail = |message: String| Ok(MergeOutcome { success: false, merge_commit_sha: None, message });
    let Some(pr) = get_pull_request(db, workspace_id, pr_id)? else {
        return fail(format!("Pull request {pr_id} not found."));
    };
    let evaluation = evaluate_merge(db, workspace_id, pr_id)?;
    if !evaluation.allowed {
        return fail(format!("Merge blocked by branch protection: {}", evaluation.reasons.join(" ")));
    }

    let uuid = uuid::Uuid::new_v4().to_string();
    let mut merge_commit_sha = format!("merge-{}", &uuid[..8]);
    if let Some(root) = git_root {
        if cli::is_option_like(&pr.target_branch) || cli::is_option_like(&pr.source_branch) {
            return fail("Git merge failed: branch names cannot start with \"-\".".into());
        }
        let message = format!("Merge PR #{}: {}", pr.number, pr.title);
        let flag = if merge_method == "squash" { "--squash" } else { "--no-ff" };
        let merged = async {
            cli::run(&["checkout", &pr.target_branch], root).await?;
            cli::run(&["merge", flag, &pr.source_branch, "-m", &message], root).await?;
            Ok::<_, cli::GitError>(cli::run(&["rev-parse", "HEAD"], root).await?.trim().to_string())
        }
        .await;
        match merged {
            Ok(sha) => merge_commit_sha = sha,
            Err(e) => return fail(format!("Git merge failed: {e}")),
        }
    }

    let now = now_ms();
    db.with(|c| {
        c.execute(
            "UPDATE git_pull_requests SET status = 'merged', merged_at = ?1, merge_commit_sha = ?2, updated_at = ?1
             WHERE workspace_id = ?3 AND pr_id = ?4",
            params![now, merge_commit_sha, workspace_id, pr_id],
        )
    })?;
    Ok(MergeOutcome {
        success: true,
        merge_commit_sha: Some(merge_commit_sha),
        message: format!("Successfully merged PR #{} into '{}'.", pr.number, pr.target_branch),
    })
}

// ================================================================== review comments

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReviewComment {
    pub comment_id: String,
    pub workspace_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    pub file_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_number: Option<i64>,
    pub author_type: String,
    pub author_id: String,
    pub content: String,
    pub status: String,
    pub created_at: i64,
    pub updated_at: i64,
}

fn row_to_comment(r: &Row<'_>) -> Result<ReviewComment> {
    Ok(ReviewComment {
        comment_id: r.get("comment_id")?,
        workspace_id: r.get("workspace_id")?,
        pr_id: r.get("pr_id")?,
        commit_sha: r.get("commit_sha")?,
        file_path: r.get("file_path")?,
        line_number: r.get("line_number")?,
        author_type: r.get("author_type")?,
        author_id: r.get("author_id")?,
        content: r.get("content")?,
        status: r.get("status")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

#[derive(Debug, Clone)]
pub struct NewComment {
    pub pr_id: Option<String>,
    pub commit_sha: Option<String>,
    pub file_path: String,
    pub line_number: Option<i64>,
    pub content: String,
    pub author_type: String,
    pub author_id: String,
}

pub fn add_comment(db: &Db, workspace_id: &str, p: &NewComment) -> Result<ReviewComment> {
    let id = new_id("comment");
    let now = now_ms();
    db.tx(|tx| {
        tx.execute(
            "INSERT INTO git_review_comments (comment_id, workspace_id, pr_id, commit_sha, file_path, line_number, author_type,
               author_id, content, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10, ?10)",
            params![id, workspace_id, p.pr_id, p.commit_sha, p.file_path, p.line_number, p.author_type, p.author_id, p.content, now],
        )?;
        tx.query_row("SELECT * FROM git_review_comments WHERE comment_id = ?1", [&id], row_to_comment)
    })
}

pub fn list_comments(db: &Db, workspace_id: &str, pr_id: Option<&str>, commit_sha: Option<&str>, file_path: Option<&str>) -> Result<Vec<ReviewComment>> {
    let all: Vec<ReviewComment> = db.with(|c| {
        let mut stmt = c.prepare("SELECT * FROM git_review_comments WHERE workspace_id = ?1 ORDER BY created_at DESC, rowid DESC")?;
        let rows = stmt.query_map([workspace_id], row_to_comment)?.collect();
        rows
    })?;
    let keep = |filter: Option<&str>, value: Option<&str>| filter.is_none_or(|f| f.is_empty() || value == Some(f));
    Ok(all
        .into_iter()
        .filter(|c| keep(pr_id, c.pr_id.as_deref()) && keep(commit_sha, c.commit_sha.as_deref()) && keep(file_path, Some(&c.file_path)))
        .collect())
}

/// `None` when the comment does not exist in this workspace.
pub fn resolve_comment(db: &Db, workspace_id: &str, comment_id: &str, resolved: bool) -> Result<Option<ReviewComment>> {
    db.tx(|tx| {
        tx.execute(
            "UPDATE git_review_comments SET status = ?1, updated_at = ?2 WHERE workspace_id = ?3 AND comment_id = ?4",
            params![if resolved { "resolved" } else { "pending" }, now_ms(), workspace_id, comment_id],
        )?;
        tx.query_row("SELECT * FROM git_review_comments WHERE workspace_id = ?1 AND comment_id = ?2", params![workspace_id, comment_id], row_to_comment)
            .optional()
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub fn seeded_db() -> (Db, String, String) {
        let db = Db::memory().unwrap();
        db.with(|c| {
            c.execute("INSERT INTO projects (project_id, organization_id, name, local_updated_at) VALUES ('proj-1', 'local', 'p', 0)", [])?;
            c.execute(
                "INSERT INTO project_workspaces (workspace_id, project_id, local_path, workspace_name, created_at, last_opened_at)
                 VALUES ('ws-1', 'proj-1', 'C:/x', 'x', 0, 0)",
                [],
            )
        })
        .unwrap();
        (db, "ws-1".into(), "proj-1".into())
    }

    fn rule(pattern: &str, pr: bool, checks: bool, force: bool) -> RuleInput {
        RuleInput { branch_pattern: pattern.into(), require_pull_request: pr, require_approvals: 1, require_passing_checks: checks, block_force_push: force, enforce_admins: false }
    }

    fn check(sha: &str, name: &str, status: &str) -> RecordCheck {
        RecordCheck { commit_sha: sha.into(), name: name.into(), status: status.into(), ..Default::default() }
    }

    #[test]
    fn checks_upsert_and_roll_up() {
        let (db, ws, _) = seeded_db();
        let first = record_check(&db, &ws, &check("sha1", "typecheck", "pending")).unwrap();
        assert_eq!((first.conclusion.as_deref(), first.completed_at), (Some("pending"), None));
        let done = record_check(&db, &ws, &RecordCheck { duration_ms: Some(1200.0), ..check("sha1", "typecheck", "success") }).unwrap();
        assert_eq!(done.check_id, first.check_id);
        assert_eq!(done.conclusion.as_deref(), Some("neutral"));
        assert!(done.completed_at.is_some());
        assert_eq!(done.duration_ms, Some(1200.0));

        assert!(check_summary(&db, &ws, "sha1").unwrap().all_passed);
        record_check(&db, &ws, &check("sha1", "lint", "failure")).unwrap();
        record_check(&db, &ws, &check("sha1", "test", "pending")).unwrap();
        let s = check_summary(&db, &ws, "sha1").unwrap();
        assert_eq!((s.all_passed, s.total, s.passed, s.failed, s.pending), (false, 3, 1, 1, 1));
        assert!(!check_summary(&db, &ws, "none").unwrap().all_passed, "no checks is not 'all passed'");
    }

    #[test]
    fn branch_protection_rules_and_push_evaluation() {
        let (db, ws, _) = seeded_db();
        let r = set_rule(&db, &ws, &RuleInput { require_approvals: 2, ..rule("main", true, true, true) }).unwrap();
        assert_eq!((r.branch_pattern.as_str(), r.require_approvals, r.require_pull_request), ("main", 2, true));
        let again = set_rule(&db, &ws, &rule("main", true, true, true)).unwrap();
        assert_eq!(again.rule_id, r.rule_id);
        assert_eq!(get_rules(&db, &ws).unwrap().len(), 1);

        let free = evaluate_push(&db, &ws, "feature-branch", &PushOptions::default()).unwrap();
        assert_eq!(free, ProtectionEvaluation { allowed: true, reasons: vec![], matched_rule: None });

        let direct = evaluate_push(&db, &ws, "main", &PushOptions::default()).unwrap();
        assert!(!direct.allowed && direct.reasons.iter().any(|r| r.contains("Pull Request")));
        let bypass = evaluate_push(&db, &ws, "main", &PushOptions { bypass_protection: true, ..Default::default() }).unwrap();
        assert!(bypass.allowed);

        set_rule(&db, &ws, &rule("release/*", false, false, true)).unwrap();
        let force = evaluate_push(&db, &ws, "release/1.0", &PushOptions { is_force: true, ..Default::default() }).unwrap();
        assert!(!force.allowed && force.reasons.iter().any(|r| r.contains("Force push")));

        set_rule(&db, &ws, &rule("staging", false, true, false)).unwrap();
        record_check(&db, &ws, &check("sha-fail", "typecheck", "failure")).unwrap();
        let checks = evaluate_push(&db, &ws, "staging", &PushOptions { commit_sha: Some("sha-fail"), ..Default::default() }).unwrap();
        assert!(!checks.allowed && checks.reasons.iter().any(|r| r.contains("requires all checks to pass")));

        assert!(matches_branch_pattern("*", "anything"));
        assert!(matches_branch_pattern("feat/*", "feat/a/b"));
        assert!(!matches_branch_pattern("v1.0", "v1x0"), "dots are literal");
        assert!(!matches_branch_pattern("main", "main2"));
    }

    #[test]
    fn push_approvals_for_agents() {
        let (db, ws, _) = seeded_db();
        assert_eq!(evaluate_push_approval(&db, &ws, "main", "abc", "user", "user").unwrap().status, "pushed");

        let d = evaluate_push_approval(&db, &ws, "main", "abc", "agent", "agent-1").unwrap();
        assert_eq!(d.status, "approval_required");
        let id = d.approval_id.unwrap();
        // Asking again reuses the pending request.
        assert_eq!(evaluate_push_approval(&db, &ws, "main", "abc", "agent", "agent-1").unwrap().approval_id.as_deref(), Some(id.as_str()));
        assert_eq!(list_approvals(&db, &ws, Some("pending"), None).unwrap().len(), 1);

        let approved = decide_approval(&db, &ws, &id, "approved", "human-1", Some("ok")).unwrap().unwrap();
        assert_eq!((approved.status.as_str(), approved.approver_id.as_deref()), ("approved", Some("human-1")));
        assert!(approved.decided_at.is_some());
        assert_eq!(evaluate_push_approval(&db, &ws, "main", "abc", "agent", "agent-1").unwrap().status, "pushed");
        assert!(decide_approval(&db, "other-ws", &id, "rejected", "x", None).unwrap().is_none());
        assert!(list_approvals(&db, &ws, None, Some("dev")).unwrap().is_empty());
    }

    fn new_pr(title: &str, source: &str, draft: bool, description: String) -> NewPullRequest {
        NewPullRequest {
            title: title.into(),
            description,
            source_branch: source.into(),
            target_branch: "main".into(),
            is_draft: draft,
            task_id: Some("TASK-VERIFY-020".into()),
            run_id: None,
            author_type: "user".into(),
            author_id: "user".into(),
        }
    }

    #[tokio::test]
    async fn pull_requests_number_update_merge_and_protect() {
        let (db, ws, proj) = seeded_db();
        let description = synthesize_description(None, "feat/runner", "main", Some("TASK-VERIFY-020"), None).await;
        let pr1 = insert_pull_request(&db, &ws, &proj, &new_pr("Add runner", "feat/runner", false, description)).unwrap();
        assert_eq!((pr1.number, pr1.status.as_str(), pr1.is_draft), (1, "open", false));
        assert!(pr1.description.contains("TASK-VERIFY-020"));
        assert_eq!(pr1.metadata, serde_json::json!({}));
        let pr2 = insert_pull_request(&db, &ws, &proj, &new_pr("Draft", "feat/review", true, "d".into())).unwrap();
        assert_eq!((pr2.number, pr2.status.as_str(), pr2.is_draft), (2, "draft", true));
        assert_eq!(list_pull_requests(&db, &ws, None, None).unwrap().len(), 2);
        assert_eq!(list_pull_requests(&db, &ws, Some("draft"), None).unwrap().len(), 1);
        assert_eq!(list_pull_requests(&db, &ws, None, Some("feat/runner")).unwrap().len(), 1);

        let updated = update_pull_request(&db, &ws, &pr1.pr_id, &PullRequestUpdate { title: Some("Add runner (v2)".into()), ..Default::default() }).unwrap().unwrap();
        assert_eq!(updated.title, "Add runner (v2)");
        assert!(update_pull_request(&db, &ws, "pr-missing", &PullRequestUpdate::default()).unwrap().is_none());

        // Protected target: drafts cannot merge.
        set_rule(&db, &ws, &rule("main", true, true, true)).unwrap();
        let blocked = merge_pull_request(&db, &ws, &pr2.pr_id, "merge", None).await.unwrap();
        assert!(!blocked.success && blocked.message.contains("Draft pull requests cannot be merged."));

        let merged = merge_pull_request(&db, &ws, &pr1.pr_id, "merge", None).await.unwrap();
        assert!(merged.success, "{}", merged.message);
        let after = get_pull_request(&db, &ws, &pr1.pr_id).unwrap().unwrap();
        assert_eq!(after.status, "merged");
        assert!(after.merged_at.is_some() && after.merge_commit_sha.is_some());
        let again = evaluate_merge(&db, &ws, &pr1.pr_id).unwrap();
        assert!(again.reasons.iter().any(|r| r.contains("already merged")));
        assert!(!merge_pull_request(&db, &ws, "pr-missing", "merge", None).await.unwrap().success);
    }

    #[tokio::test]
    async fn merge_runs_git_in_a_real_repository() {
        use super::super::cli::tests::{git, repo_with_commit};
        let (db, ws, proj) = seeded_db();
        let repo = repo_with_commit("conflux-git-merge").await;
        git(&["checkout", "-b", "feat/x"], &repo.0).await;
        std::fs::write(repo.0.join("x.txt"), "x").unwrap();
        git(&["add", "x.txt"], &repo.0).await;
        git(&["commit", "-m", "add x"], &repo.0).await;

        let description = synthesize_description(Some(&repo.0), "feat/x", "main", None, None).await;
        assert!(description.contains("add x"), "{description}");
        let pr = insert_pull_request(&db, &ws, &proj, &new_pr("X", "feat/x", false, description)).unwrap();
        let merged = merge_pull_request(&db, &ws, &pr.pr_id, "merge", Some(&repo.0)).await.unwrap();
        assert!(merged.success, "{}", merged.message);
        assert_eq!(merged.merge_commit_sha.as_ref().map(String::len), Some(40));
        assert!(repo.0.join("x.txt").exists());

        let evil = insert_pull_request(&db, &ws, &proj, &NewPullRequest { target_branch: "--output=pwned".into(), ..new_pr("Y", "feat/x", false, "d".into()) }).unwrap();
        let refused = merge_pull_request(&db, &ws, &evil.pr_id, "merge", Some(&repo.0)).await.unwrap();
        assert!(!refused.success);
        assert!(!repo.0.join("pwned").exists());
    }

    #[test]
    fn review_comments_add_filter_resolve() {
        let (db, ws, _) = seeded_db();
        let c = add_comment(
            &db,
            &ws,
            &NewComment { pr_id: None, commit_sha: Some("abc".into()), file_path: "src/a.ts".into(), line_number: Some(3), content: "nit".into(), author_type: "agent".into(), author_id: "reviewer".into() },
        )
        .unwrap();
        assert_eq!((c.status.as_str(), c.line_number), ("pending", Some(3)));
        assert_eq!(list_comments(&db, &ws, None, Some("abc"), None).unwrap().len(), 1);
        assert!(list_comments(&db, &ws, None, None, Some("other.ts")).unwrap().is_empty());
        let resolved = resolve_comment(&db, &ws, &c.comment_id, true).unwrap().unwrap();
        assert_eq!(resolved.status, "resolved");
        assert!(resolve_comment(&db, &ws, "missing", true).unwrap().is_none());
    }
}
