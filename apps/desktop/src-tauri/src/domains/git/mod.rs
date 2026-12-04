//! `git:*` and `git:remote:*` channels (port of `ipc/handlers/git.ts`, `ipc/handlers/gitRemote.ts`
//! and `src/main/git/**`).
//!
//! Workspace-scoped channels only act on the open workspace (`workspace::require_active`).
//! Git runs as `git <args...>` through `services::process` (see `cli`). Provider tokens stay
//! in the secret store (see `remote`). The desktop policy check for `git:switchBranch`,
//! `git:commit`, `git:init` and `git:clone` runs in `ipc::policy` before these handlers.

pub mod cli;
pub mod clone_url;
pub mod provenance;
pub mod remote;
pub mod review;

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::json;

use self::cli::{BranchInfo, Commit, StatusResult, Trailers};
use self::provenance::CommitProvenance;
use self::remote::providers::{DiscoveryOptions, ProviderKind, RemoteRepository};
use self::remote::{Connection, RepoLink, SyncResult};
use self::review::{CheckRun, ProtectionEvaluation, ProtectionRule, PullRequest, PushApproval, ReviewComment};
use super::workspace::{self, WorkspaceRecord};
use crate::error::{IpcError, IpcResult};
use crate::fs::pathsafe;
use crate::ipc::{Ctx, NoArgs, Registry};
use crate::services::audit::{self, Actor};

const ACTOR_TYPES: [&str; 3] = ["user", "agent", "system"];
const PR_STATUSES: [&str; 4] = ["open", "draft", "merged", "closed"];
const CHECK_STATUSES: [&str; 4] = ["pending", "success", "failure", "skipped"];
const APPROVAL_STATUSES: [&str; 3] = ["pending", "approved", "rejected"];

// ------------------------------------------------------------------ validation helpers

fn required(field: &str, value: &str) -> IpcResult<()> {
    if value.is_empty() {
        return Err(IpcError::invalid(format!("{field} must not be empty.")));
    }
    Ok(())
}

fn max_chars(field: &str, value: &str, max: usize) -> IpcResult<()> {
    if value.chars().count() > max {
        return Err(IpcError::invalid(format!("{field} must be at most {max} characters.")));
    }
    Ok(())
}

fn one_of(field: &str, value: &str, allowed: &[&str]) -> IpcResult<()> {
    if !allowed.contains(&value) {
        return Err(IpcError::invalid(format!("{field} must be one of: {}.", allowed.join(", "))));
    }
    Ok(())
}

fn opt_one_of(field: &str, value: &Option<String>, allowed: &[&str]) -> IpcResult<()> {
    value.as_deref().map_or(Ok(()), |v| one_of(field, v, allowed))
}

fn not_option_like(field: &str, value: &str) -> IpcResult<()> {
    if cli::is_option_like(value) {
        return Err(IpcError::invalid(format!("{field} cannot start with \"-\".")));
    }
    Ok(())
}

fn require_git_root(ws: &WorkspaceRecord) -> IpcResult<PathBuf> {
    ws.git_root.as_deref().map(PathBuf::from).ok_or_else(|| IpcError::not_found("The current workspace is not a Git repository."))
}

fn user_actor() -> Actor {
    Actor { kind: "user".into(), id: "current_user".into(), name: Some("Current User".into()) }
}

fn audit_git(ctx: &Ctx, workspace_id: &str, action: &str, status: &str, metadata: serde_json::Value) {
    audit::record_quiet(
        &ctx.core.db,
        audit::Record { workspace_id, category: "git", action, actor: user_actor(), status, resource_id: None, resource_type: None, metadata },
    );
}

fn non_empty(v: Option<String>) -> Option<String> {
    v.filter(|s| !s.is_empty())
}

// ------------------------------------------------------------------ requests / responses

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceReq {
    workspace_id: String,
}

impl WorkspaceReq {
    fn validate(&self) -> IpcResult<()> {
        required("workspaceId", &self.workspace_id)
    }
}

#[derive(Serialize)]
struct StatusResponse {
    status: StatusResult,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitResponse {
    git_root: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloneReq {
    url: String,
    parent_dir: Option<String>,
}

#[derive(Serialize)]
struct CloneResponse {
    workspace: Option<WorkspaceRecord>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LogReq {
    workspace_id: String,
    skip: Option<i64>,
    max_count: Option<i64>,
    path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LogResponse {
    commits: Vec<Commit>,
    has_more: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiffReq {
    workspace_id: String,
    relative_path: Option<String>,
    staged: Option<bool>,
}

#[derive(Serialize)]
struct DiffResponse {
    diff: String,
}

#[derive(Serialize)]
struct BranchesResponse {
    branches: Vec<BranchInfo>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwitchBranchReq {
    workspace_id: String,
    branch_name: String,
    create_new: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SwitchBranchResponse {
    current_branch: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathsReq {
    workspace_id: String,
    paths: Vec<String>,
}

impl PathsReq {
    fn validate(&self) -> IpcResult<()> {
        required("workspaceId", &self.workspace_id)?;
        if self.paths.is_empty() || self.paths.iter().any(String::is_empty) {
            return Err(IpcError::invalid("paths must contain at least one non-empty path."));
        }
        Ok(())
    }
}

#[derive(Serialize)]
struct Staged {
    staged: bool,
}

#[derive(Serialize)]
struct Unstaged {
    unstaged: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitReq {
    workspace_id: String,
    message: String,
    task_id: Option<String>,
    agent_id: Option<String>,
    run_id: Option<String>,
    intent_id: Option<String>,
    verification_id: Option<String>,
    actor_type: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CommitResponse {
    commit_hash: String,
    summary: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FetchReq {
    workspace_id: String,
    remote: Option<String>,
}

#[derive(Serialize)]
struct Fetched {
    fetched: bool,
}

#[derive(Serialize)]
struct SummaryResponse {
    summary: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PushReq {
    workspace_id: String,
    set_upstream: Option<bool>,
    force: Option<bool>,
    bypass_protection: Option<bool>,
    actor_type: Option<String>,
    actor_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PushResponse {
    summary: String,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    approval_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitShaReq {
    workspace_id: String,
    commit_sha: String,
}

#[derive(Serialize)]
struct ProvenanceResponse {
    provenance: Option<CommitProvenance>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RequestPushApprovalReq {
    workspace_id: String,
    branch: String,
    remote: Option<String>,
    notes: Option<String>,
    requester_type: Option<String>,
    requester_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecidePushReq {
    workspace_id: String,
    push_approval_id: String,
    approver_id: String,
    notes: Option<String>,
}

#[derive(Serialize)]
struct ApprovalResponse {
    approval: PushApproval,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListApprovalsReq {
    workspace_id: String,
    status: Option<String>,
    branch: Option<String>,
}

#[derive(Serialize)]
struct ApprovalsResponse {
    approvals: Vec<PushApproval>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatePrReq {
    workspace_id: String,
    title: String,
    description: Option<String>,
    source_branch: String,
    target_branch: Option<String>,
    is_draft: Option<bool>,
    task_id: Option<String>,
    run_id: Option<String>,
    author_type: Option<String>,
    author_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PrResponse {
    pull_request: PullRequest,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListPrsReq {
    workspace_id: String,
    status: Option<String>,
    branch: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PrsResponse {
    pull_requests: Vec<PullRequest>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrIdReq {
    workspace_id: String,
    pr_id: String,
}

#[derive(Serialize)]
struct AllowedReasons {
    allowed: bool,
    reasons: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PrDetailsResponse {
    pull_request: PullRequest,
    checks: Vec<CheckRun>,
    comments: Vec<ReviewComment>,
    protection_evaluation: AllowedReasons,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdatePrReq {
    workspace_id: String,
    pr_id: String,
    title: Option<String>,
    description: Option<String>,
    status: Option<String>,
    is_draft: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MergePrReq {
    workspace_id: String,
    pr_id: String,
    merge_method: Option<String>,
    #[allow(dead_code)] // accepted for contract parity; the merge records no author
    author_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MergeResponse {
    success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    merge_commit_sha: Option<String>,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddCommentReq {
    workspace_id: String,
    pr_id: Option<String>,
    commit_sha: Option<String>,
    file_path: String,
    line_number: Option<i64>,
    content: String,
    author_type: Option<String>,
    author_id: Option<String>,
}

#[derive(Serialize)]
struct CommentResponse {
    comment: ReviewComment,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListCommentsReq {
    workspace_id: String,
    pr_id: Option<String>,
    commit_sha: Option<String>,
    file_path: Option<String>,
}

#[derive(Serialize)]
struct CommentsResponse {
    comments: Vec<ReviewComment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResolveCommentReq {
    workspace_id: String,
    comment_id: String,
    resolved: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecordCheckReq {
    workspace_id: String,
    commit_sha: String,
    pr_id: Option<String>,
    name: String,
    status: String,
    conclusion: Option<String>,
    details_url: Option<String>,
    duration_ms: Option<f64>,
    verification_evidence_id: Option<String>,
}

#[derive(Serialize)]
struct CheckResponse {
    check: CheckRun,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ChecksResponse {
    checks: Vec<CheckRun>,
    all_passed: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetProtectionReq {
    workspace_id: String,
    branch_pattern: String,
    require_pull_request: Option<bool>,
    require_approvals: Option<i64>,
    require_passing_checks: Option<bool>,
    block_force_push: Option<bool>,
    enforce_admins: Option<bool>,
}

#[derive(Serialize)]
struct RuleResponse {
    rule: ProtectionRule,
}

#[derive(Serialize)]
struct RulesResponse {
    rules: Vec<ProtectionRule>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvaluateProtectionReq {
    workspace_id: String,
    branch: String,
    action: String,
    is_force: Option<bool>,
    pr_id: Option<String>,
    actor_type: Option<String>,
}

// ---- remote

#[derive(Serialize)]
struct ConnectionsResponse {
    connections: Vec<Connection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectReq {
    provider: String,
    name: String,
    auth_type: Option<String>,
    token: String,
    username: Option<String>,
    instance_url: Option<String>,
}

#[derive(Serialize)]
struct ConnectionResponse {
    connection: Connection,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionIdReq {
    connection_id: String,
}

#[derive(Serialize)]
struct SuccessResponse {
    success: bool,
}

#[derive(Serialize)]
struct TestResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoverReq {
    connection_id: Option<String>,
    query: Option<String>,
    visibility: Option<String>,
    page: Option<i64>,
    per_page: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscoverResponse {
    repositories: Vec<RemoteRepository>,
    total_count: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GetRepoReq {
    connection_id: String,
    repo_full_name: String,
}

#[derive(Serialize)]
struct RepositoryResponse {
    repository: RemoteRepository,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncReq {
    workspace_id: String,
    connection_id: Option<String>,
    repo_full_name: Option<String>,
}

#[derive(Serialize)]
struct SyncResponse {
    result: SyncResult,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LinkReq {
    workspace_id: String,
    connection_id: String,
    repo_full_name: String,
    remote_url: String,
    default_branch: Option<String>,
}

#[derive(Serialize)]
struct LinkResponse {
    success: bool,
    link: RepoLink,
}

#[derive(Serialize)]
struct WorkspaceLinkResponse {
    link: Option<RepoLink>,
}

// ------------------------------------------------------------------ registration

pub fn register(r: &mut Registry) {
    register_local(r);
    register_review(r);
    register_remote(r);
}

fn register_local(r: &mut Registry) {
    r.add("git:getStatus", |ctx: Ctx, req: WorkspaceReq| async move {
        req.validate()?;
        let ws = workspace::require_active(&ctx, &req.workspace_id)?;
        let Some(root) = ws.git_root.as_deref().map(PathBuf::from) else {
            return Ok(StatusResponse { status: StatusResult::not_a_repo() });
        };
        Ok(StatusResponse { status: cli::get_status(&root).await? })
    });

    r.add("git:init", |ctx: Ctx, req: WorkspaceReq| async move {
        req.validate()?;
        let ws = workspace::require_active(&ctx, &req.workspace_id)?;
        if ws.git_root.is_some() {
            return Err(IpcError::invalid("This folder is already inside a Git repository."));
        }
        if let Err(e) = cli::init(&ws.root()).await {
            audit_git(&ctx, &req.workspace_id, "git.init", "failure", json!({}));
            return Err(e.into());
        }
        let git_root = workspace::refresh_git_root(&ctx)?
            .and_then(|w| w.git_root)
            .ok_or_else(|| IpcError::internal("Git reported success but no repository was found."))?;
        audit_git(&ctx, &req.workspace_id, "git.init", "success", json!({}));
        Ok(InitResponse { git_root })
    });

    r.add("git:clone", |ctx: Ctx, req: CloneReq| async move {
        if req.url.chars().count() > 2048 {
            return Err(IpcError::invalid("That URL is too long."));
        }
        let url = clone_url::validate(&req.url).map_err(|e| IpcError::invalid(e.0))?;
        let name = clone_url::repository_name(&url).map_err(|e| IpcError::invalid(e.0))?;
        let parent = match req.parent_dir {
            Some(dir) => {
                required("parentDir", &dir)?;
                PathBuf::from(dir)
            }
            None => match workspace::pick_folder(&ctx).await {
                Some(dir) => dir,
                None => return Ok(CloneResponse { workspace: None }),
            },
        };
        if !parent.is_absolute() || !parent.is_dir() {
            return Err(IpcError::invalid("The destination folder does not exist."));
        }
        let destination = parent.join(&name);
        if std::fs::symlink_metadata(&destination).is_ok() {
            return Err(IpcError::invalid(format!("A folder named \"{name}\" already exists there. Choose another location.")));
        }
        cli::clone(&url, &destination, &parent).await?;
        let ws = workspace::open_at_path(&ctx, &destination.to_string_lossy())?;
        // Only the host is recorded: URLs can embed credentials (https://token@host/...).
        audit_git(&ctx, &ws.workspace_id, "git.clone", "success", json!({ "host": clone_url::host(&url) }));
        Ok(CloneResponse { workspace: Some(ws) })
    });

    r.add("git:getLog", |ctx: Ctx, req: LogReq| async move {
        required("workspaceId", &req.workspace_id)?;
        if req.skip.is_some_and(|s| s < 0) {
            return Err(IpcError::invalid("skip must be a non-negative integer."));
        }
        if req.max_count.is_some_and(|m| m <= 0) {
            return Err(IpcError::invalid("maxCount must be a positive integer."));
        }
        let ws = workspace::require_active(&ctx, &req.workspace_id)?;
        let Some(root) = ws.git_root.as_deref().map(PathBuf::from) else {
            return Ok(LogResponse { commits: vec![], has_more: false });
        };
        let skip = req.skip.unwrap_or(0) as u64;
        let max_count = req.max_count.unwrap_or(50) as u64;
        let (commits, has_more) = cli::log_paginated(&root, skip, max_count, req.path.as_deref().filter(|p| !p.is_empty())).await;
        Ok(LogResponse { commits, has_more })
    });

    r.add("git:getDiff", |ctx: Ctx, req: DiffReq| async move {
        required("workspaceId", &req.workspace_id)?;
        if let Some(p) = &req.relative_path {
            max_chars("relativePath", p, 4096)?;
        }
        let ws = workspace::require_active(&ctx, &req.workspace_id)?;
        let root = require_git_root(&ws)?;
        let relative = req.relative_path.as_deref().filter(|p| !p.is_empty());
        if let Some(rel) = relative {
            pathsafe::resolve_within(&ws.root(), rel).map_err(|e| IpcError::invalid(e.0))?;
        }
        Ok(DiffResponse { diff: cli::get_diff(&root, relative, req.staged.unwrap_or(false)).await? })
    });

    r.add("git:listBranches", |ctx: Ctx, req: WorkspaceReq| async move {
        req.validate()?;
        let root = require_git_root(&workspace::require_active(&ctx, &req.workspace_id)?)?;
        Ok(BranchesResponse { branches: cli::list_branches(&root).await? })
    });

    r.add("git:switchBranch", |ctx: Ctx, req: SwitchBranchReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("branchName", &req.branch_name)?;
        not_option_like("Branch name", &req.branch_name)?;
        let root = require_git_root(&workspace::require_active(&ctx, &req.workspace_id)?)?;
        let current_branch = cli::switch_branch(&root, &req.branch_name, req.create_new.unwrap_or(false)).await?;
        Ok(SwitchBranchResponse { current_branch })
    });

    r.add("git:stage", |ctx: Ctx, req: PathsReq| async move {
        req.validate()?;
        let root = require_git_root(&workspace::require_active(&ctx, &req.workspace_id)?)?;
        cli::stage(&root, &req.paths).await?;
        Ok(Staged { staged: true })
    });

    r.add("git:unstage", |ctx: Ctx, req: PathsReq| async move {
        req.validate()?;
        let root = require_git_root(&workspace::require_active(&ctx, &req.workspace_id)?)?;
        cli::unstage(&root, &req.paths).await?;
        Ok(Unstaged { unstaged: true })
    });

    r.add("git:commit", |ctx: Ctx, req: CommitReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("message", &req.message)?;
        max_chars("message", &req.message, 10_000)?;
        opt_one_of("actorType", &req.actor_type, &ACTOR_TYPES)?;
        let ws = workspace::require_active(&ctx, &req.workspace_id)?;
        let root = require_git_root(&ws)?;
        let trailers = Trailers {
            task_id: req.task_id.clone(),
            agent_id: req.agent_id.clone(),
            run_id: req.run_id.clone(),
            intent_id: req.intent_id.clone(),
            verification_id: req.verification_id.clone(),
            provenance_id: None,
        };
        let (commit_hash, summary) = cli::commit(&root, &req.message, &trailers).await?;

        // Provenance is best-effort: a failure here never fails the commit.
        let branch = cli::get_status(&root).await.ok().and_then(|s| s.current_branch).unwrap_or_else(|| "unknown".into());
        let recorded = provenance::record_git_revision(
            &ctx.core.db,
            &provenance::GitRevision {
                workspace_id: &req.workspace_id,
                project_id: &ws.project_id,
                commit_sha: &commit_hash,
                commit_message: &req.message,
                git_branch: &branch,
                actor_type: req.actor_type.as_deref().unwrap_or("user"),
                actor_id: req.agent_id.as_deref().unwrap_or("user"),
                task_id: req.task_id.as_deref(),
                run_id: req.run_id.as_deref(),
                metadata: serde_json::to_value(&trailers).unwrap_or_default(),
            },
        );
        if let Err(e) = recorded {
            log::warn!("commit provenance was not recorded: {e}");
        }
        Ok(CommitResponse { commit_hash, summary })
    });

    r.add("git:fetch", |ctx: Ctx, req: FetchReq| async move {
        required("workspaceId", &req.workspace_id)?;
        if let Some(remote) = &req.remote {
            required("remote", remote)?;
            max_chars("remote", remote, 200)?;
            not_option_like("Remote name", remote)?;
        }
        let root = require_git_root(&workspace::require_active(&ctx, &req.workspace_id)?)?;
        cli::fetch(&root, req.remote.as_deref().unwrap_or("origin")).await?;
        Ok(Fetched { fetched: true })
    });

    r.add("git:pull", |ctx: Ctx, req: WorkspaceReq| async move {
        req.validate()?;
        let root = require_git_root(&workspace::require_active(&ctx, &req.workspace_id)?)?;
        Ok(SummaryResponse { summary: cli::pull(&root).await? })
    });

    r.add("git:push", |ctx: Ctx, req: PushReq| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("actorType", &req.actor_type, &ACTOR_TYPES)?;
        let ws = workspace::require_active(&ctx, &req.workspace_id)?;
        let root = require_git_root(&ws)?;
        let status = cli::get_status(&root).await?;
        let Some(branch) = status.current_branch else {
            return Err(IpcError::invalid("Cannot push while not on a branch."));
        };
        let head = cli::rev_parse_head(&root).await;
        let db = &ctx.core.db;

        let protection = review::evaluate_push(
            db,
            &req.workspace_id,
            &branch,
            &review::PushOptions { is_force: req.force.unwrap_or(false), bypass_protection: req.bypass_protection.unwrap_or(false), commit_sha: Some(&head) },
        )?;
        if !protection.allowed {
            let reasons = protection.reasons.join(" ");
            return Ok(PushResponse { summary: format!("Push blocked by branch protection: {reasons}"), status: "blocked", approval_id: None, reason: Some(reasons) });
        }

        // Agent-initiated pushes need a human-approved request for this branch + commit.
        let approval = review::evaluate_push_approval(
            db,
            &req.workspace_id,
            &branch,
            &head,
            req.actor_type.as_deref().unwrap_or("user"),
            req.actor_id.as_deref().unwrap_or("user"),
        )?;
        if approval.status != "pushed" {
            return Ok(PushResponse {
                summary: format!("Push requires approval. Request created ({}).", approval.approval_id.as_deref().unwrap_or("unknown")),
                status: "approval_required",
                approval_id: approval.approval_id,
                reason: approval.reason,
            });
        }

        let summary = cli::push(&root, Some(&branch), req.set_upstream.unwrap_or(false)).await?;
        Ok(PushResponse { summary, status: "pushed", approval_id: None, reason: None })
    });

    r.add("git:getCommitProvenance", |ctx: Ctx, req: CommitShaReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("commitSha", &req.commit_sha)?;
        let root = require_git_root(&workspace::require_active(&ctx, &req.workspace_id)?)?;
        Ok(ProvenanceResponse { provenance: provenance::get_commit_provenance(&ctx.core.db, &root, &req.commit_sha, &req.workspace_id).await })
    });
}

fn register_review(r: &mut Registry) {
    r.add("git:requestPushApproval", |ctx: Ctx, req: RequestPushApprovalReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("branch", &req.branch)?;
        if let Some(remote) = &req.remote {
            required("remote", remote)?;
        }
        opt_one_of("requesterType", &req.requester_type, &ACTOR_TYPES)?;
        let root = require_git_root(&workspace::require_active(&ctx, &req.workspace_id)?)?;
        let head = cli::rev_parse_head(&root).await;
        let approval = review::request_approval(
            &ctx.core.db,
            &req.workspace_id,
            &review::ApprovalRequest {
                branch: req.branch,
                remote: req.remote.unwrap_or_else(|| "origin".into()),
                commit_sha: head,
                requester_id: req.requester_id.unwrap_or_else(|| "user".into()),
                requester_type: req.requester_type.unwrap_or_else(|| "user".into()),
                notes: req.notes,
            },
        )?;
        Ok(ApprovalResponse { approval })
    });

    for (channel, status) in [("git:approvePush", "approved"), ("git:rejectPush", "rejected")] {
        r.add(channel, move |ctx: Ctx, req: DecidePushReq| async move {
            required("workspaceId", &req.workspace_id)?;
            required("pushApprovalId", &req.push_approval_id)?;
            required("approverId", &req.approver_id)?;
            workspace::require_active(&ctx, &req.workspace_id)?;
            let approval = review::decide_approval(&ctx.core.db, &req.workspace_id, &req.push_approval_id, status, &req.approver_id, req.notes.as_deref())?
                .ok_or_else(|| IpcError::internal(format!("Push approval {} not found.", req.push_approval_id)))?;
            Ok(ApprovalResponse { approval })
        });
    }

    r.add("git:getPushApprovals", |ctx: Ctx, req: ListApprovalsReq| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("status", &req.status, &APPROVAL_STATUSES)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        Ok(ApprovalsResponse { approvals: review::list_approvals(&ctx.core.db, &req.workspace_id, req.status.as_deref(), req.branch.as_deref())? })
    });

    r.add("git:createPullRequest", |ctx: Ctx, req: CreatePrReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("title", &req.title)?;
        max_chars("title", &req.title, 300)?;
        required("sourceBranch", &req.source_branch)?;
        if let Some(t) = &req.target_branch {
            required("targetBranch", t)?;
        }
        opt_one_of("authorType", &req.author_type, &ACTOR_TYPES)?;
        let ws = workspace::require_active(&ctx, &req.workspace_id)?;
        let git_root = ws.git_root.as_deref().map(PathBuf::from);
        let target_branch = req.target_branch.unwrap_or_else(|| "main".into());
        let description = match req.description.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
            Some(d) => d.to_string(),
            None => review::synthesize_description(git_root.as_deref(), &req.source_branch, &target_branch, req.task_id.as_deref(), req.run_id.as_deref()).await,
        };
        let pull_request = review::insert_pull_request(
            &ctx.core.db,
            &req.workspace_id,
            &ws.project_id,
            &review::NewPullRequest {
                title: req.title,
                description,
                source_branch: req.source_branch,
                target_branch,
                is_draft: req.is_draft.unwrap_or(false),
                task_id: req.task_id,
                run_id: req.run_id,
                author_type: req.author_type.unwrap_or_else(|| "user".into()),
                author_id: req.author_id.unwrap_or_else(|| "user".into()),
            },
        )?;
        Ok(PrResponse { pull_request })
    });

    r.add("git:getPullRequests", |ctx: Ctx, req: ListPrsReq| async move {
        required("workspaceId", &req.workspace_id)?;
        opt_one_of("status", &req.status, &PR_STATUSES)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        Ok(PrsResponse { pull_requests: review::list_pull_requests(&ctx.core.db, &req.workspace_id, req.status.as_deref(), req.branch.as_deref())? })
    });

    r.add("git:getPullRequestDetails", |ctx: Ctx, req: PrIdReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("prId", &req.pr_id)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let db = &ctx.core.db;
        let pull_request = review::get_pull_request(db, &req.workspace_id, &req.pr_id)?
            .ok_or_else(|| IpcError::not_found(format!("Pull request {} not found.", req.pr_id)))?;
        let checks = review::list_checks(db, &req.workspace_id, pull_request.merge_commit_sha.as_deref().unwrap_or(&pull_request.source_branch))?;
        let comments = review::list_comments(db, &req.workspace_id, Some(&req.pr_id), None, None)?;
        let evaluation = review::evaluate_merge(db, &req.workspace_id, &req.pr_id)?;
        Ok(PrDetailsResponse {
            pull_request,
            checks,
            comments,
            protection_evaluation: AllowedReasons { allowed: evaluation.allowed, reasons: evaluation.reasons },
        })
    });

    r.add("git:updatePullRequest", |ctx: Ctx, req: UpdatePrReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("prId", &req.pr_id)?;
        if let Some(t) = &req.title {
            required("title", t)?;
            max_chars("title", t, 300)?;
        }
        opt_one_of("status", &req.status, &PR_STATUSES)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let update = review::PullRequestUpdate { title: req.title, description: req.description, status: req.status, is_draft: req.is_draft };
        let pull_request = review::update_pull_request(&ctx.core.db, &req.workspace_id, &req.pr_id, &update)?
            .ok_or_else(|| IpcError::internal(format!("Pull request {} not found.", req.pr_id)))?;
        Ok(PrResponse { pull_request })
    });

    r.add("git:mergePullRequest", |ctx: Ctx, req: MergePrReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("prId", &req.pr_id)?;
        opt_one_of("mergeMethod", &req.merge_method, &["merge", "squash", "rebase"])?;
        let ws = workspace::require_active(&ctx, &req.workspace_id)?;
        let git_root = ws.git_root.as_deref().map(PathBuf::from);
        let outcome = review::merge_pull_request(&ctx.core.db, &req.workspace_id, &req.pr_id, req.merge_method.as_deref().unwrap_or("merge"), git_root.as_deref()).await?;
        Ok(MergeResponse { success: outcome.success, merge_commit_sha: outcome.merge_commit_sha, message: outcome.message })
    });

    r.add("git:addReviewComment", |ctx: Ctx, req: AddCommentReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("filePath", &req.file_path)?;
        required("content", &req.content)?;
        max_chars("content", &req.content, 10_000)?;
        if req.line_number.is_some_and(|n| n <= 0) {
            return Err(IpcError::invalid("lineNumber must be a positive integer."));
        }
        opt_one_of("authorType", &req.author_type, &ACTOR_TYPES)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let comment = review::add_comment(
            &ctx.core.db,
            &req.workspace_id,
            &review::NewComment {
                pr_id: non_empty(req.pr_id),
                commit_sha: non_empty(req.commit_sha),
                file_path: req.file_path,
                line_number: req.line_number,
                content: req.content,
                author_type: req.author_type.unwrap_or_else(|| "user".into()),
                author_id: req.author_id.unwrap_or_else(|| "user".into()),
            },
        )?;
        Ok(CommentResponse { comment })
    });

    r.add("git:listReviewComments", |ctx: Ctx, req: ListCommentsReq| async move {
        required("workspaceId", &req.workspace_id)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let comments = review::list_comments(&ctx.core.db, &req.workspace_id, req.pr_id.as_deref(), req.commit_sha.as_deref(), req.file_path.as_deref())?;
        Ok(CommentsResponse { comments })
    });

    r.add("git:resolveReviewComment", |ctx: Ctx, req: ResolveCommentReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("commentId", &req.comment_id)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let comment = review::resolve_comment(&ctx.core.db, &req.workspace_id, &req.comment_id, req.resolved.unwrap_or(true))?
            .ok_or_else(|| IpcError::internal(format!("Comment {} not found.", req.comment_id)))?;
        Ok(CommentResponse { comment })
    });

    r.add("git:recordCheckRun", |ctx: Ctx, req: RecordCheckReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("commitSha", &req.commit_sha)?;
        required("name", &req.name)?;
        one_of("status", &req.status, &CHECK_STATUSES)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let check = review::record_check(
            &ctx.core.db,
            &req.workspace_id,
            &review::RecordCheck {
                commit_sha: req.commit_sha,
                name: req.name,
                status: req.status,
                conclusion: req.conclusion,
                details_url: req.details_url,
                duration_ms: req.duration_ms,
                verification_evidence_id: req.verification_evidence_id,
                pr_id: non_empty(req.pr_id),
            },
        )?;
        Ok(CheckResponse { check })
    });

    r.add("git:listCheckRuns", |ctx: Ctx, req: CommitShaReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("commitSha", &req.commit_sha)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let summary = review::check_summary(&ctx.core.db, &req.workspace_id, &req.commit_sha)?;
        Ok(ChecksResponse { checks: summary.checks, all_passed: summary.all_passed })
    });

    r.add("git:setBranchProtection", |ctx: Ctx, req: SetProtectionReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("branchPattern", &req.branch_pattern)?;
        if req.require_approvals.is_some_and(|n| n < 0) {
            return Err(IpcError::invalid("requireApprovals must be a non-negative integer."));
        }
        workspace::require_active(&ctx, &req.workspace_id)?;
        let rule = review::set_rule(
            &ctx.core.db,
            &req.workspace_id,
            &review::RuleInput {
                branch_pattern: req.branch_pattern,
                require_pull_request: req.require_pull_request.unwrap_or(true),
                require_approvals: req.require_approvals.unwrap_or(1),
                require_passing_checks: req.require_passing_checks.unwrap_or(true),
                block_force_push: req.block_force_push.unwrap_or(true),
                enforce_admins: req.enforce_admins.unwrap_or(false),
            },
        )?;
        Ok(RuleResponse { rule })
    });

    r.add("git:getBranchProtections", |ctx: Ctx, req: WorkspaceReq| async move {
        req.validate()?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        Ok(RulesResponse { rules: review::get_rules(&ctx.core.db, &req.workspace_id)? })
    });

    r.add("git:evaluateBranchProtection", |ctx: Ctx, req: EvaluateProtectionReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("branch", &req.branch)?;
        one_of("action", &req.action, &["push", "merge"])?;
        opt_one_of("actorType", &req.actor_type, &ACTOR_TYPES)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let evaluation: ProtectionEvaluation = if req.action == "push" {
            review::evaluate_push(&ctx.core.db, &req.workspace_id, &req.branch, &review::PushOptions { is_force: req.is_force.unwrap_or(false), ..Default::default() })?
        } else {
            review::evaluate_merge(&ctx.core.db, &req.workspace_id, req.pr_id.as_deref().unwrap_or(""))?
        };
        Ok(evaluation)
    });
}

fn register_remote(r: &mut Registry) {
    r.add("git:remote:listConnections", |ctx: Ctx, _: NoArgs| async move {
        let connections = remote::list_connections(&ctx.core.db).map_err(IpcError::internal)?;
        Ok(ConnectionsResponse { connections })
    });

    r.add("git:remote:connect", |ctx: Ctx, req: ConnectReq| async move {
        let provider = ProviderKind::parse(&req.provider).ok_or_else(|| IpcError::invalid(format!("provider must be one of: {}.", ProviderKind::ALL.join(", "))))?;
        required("name", &req.name)?;
        max_chars("name", &req.name, 100)?;
        required("token", &req.token)?;
        opt_one_of("authType", &req.auth_type, &["pat", "oauth", "app"])?;
        let instance_url = non_empty(req.instance_url);
        if instance_url.as_deref().is_some_and(|u| !remote::valid_instance_url(u)) {
            return Err(IpcError::invalid("The server URL must be an http(s) URL without credentials."));
        }
        let params = remote::ConnectParams {
            provider,
            name: req.name,
            auth_type: req.auth_type.unwrap_or_else(|| "pat".into()),
            token: req.token,
            username: non_empty(req.username),
            instance_url,
        };
        let connection = remote::connect(&ctx.core.db, &ctx.core.secrets, params).await.map_err(IpcError::invalid)?;
        Ok(ConnectionResponse { connection })
    });

    r.add("git:remote:disconnect", |ctx: Ctx, req: ConnectionIdReq| async move {
        required("connectionId", &req.connection_id)?;
        let success = remote::disconnect(&ctx.core.db, &ctx.core.secrets, &req.connection_id).map_err(IpcError::internal)?;
        Ok(SuccessResponse { success })
    });

    r.add("git:remote:testConnection", |ctx: Ctx, req: ConnectionIdReq| async move {
        required("connectionId", &req.connection_id)?;
        let (ok, message) = remote::test_connection(&ctx.core.db, &ctx.core.secrets, &req.connection_id).await.map_err(IpcError::internal)?;
        Ok(TestResponse { ok, message })
    });

    r.add("git:remote:discoverRepositories", |ctx: Ctx, req: DiscoverReq| async move {
        opt_one_of("visibility", &req.visibility, &["all", "public", "private"])?;
        if req.page.is_some_and(|p| p <= 0) {
            return Err(IpcError::invalid("page must be a positive integer."));
        }
        if req.per_page.is_some_and(|p| !(1..=100).contains(&p)) {
            return Err(IpcError::invalid("perPage must be an integer between 1 and 100."));
        }
        let options = DiscoveryOptions {
            query: non_empty(req.query),
            visibility: non_empty(req.visibility),
            page: req.page.and_then(|p| u32::try_from(p).ok()),
            per_page: req.per_page.and_then(|p| u32::try_from(p).ok()),
        };
        let connection_id = non_empty(req.connection_id);
        let (repositories, total_count) =
            remote::discover_repositories(&ctx.core.db, &ctx.core.secrets, connection_id.as_deref(), &options).await.map_err(IpcError::internal)?;
        Ok(DiscoverResponse { repositories, total_count })
    });

    r.add("git:remote:getRepository", |ctx: Ctx, req: GetRepoReq| async move {
        required("connectionId", &req.connection_id)?;
        required("repoFullName", &req.repo_full_name)?;
        if !remote::valid_repo_full_name(&req.repo_full_name) {
            return Err(IpcError::invalid("That repository name is not valid."));
        }
        let repository = remote::get_repository(&ctx.core.db, &ctx.core.secrets, &req.connection_id, &req.repo_full_name)
            .await
            .map_err(IpcError::not_found)?;
        Ok(RepositoryResponse { repository })
    });

    r.add("git:remote:syncMetadata", |ctx: Ctx, req: SyncReq| async move {
        required("workspaceId", &req.workspace_id)?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let result = remote::sync_metadata(&ctx.core.db, &ctx.core.secrets, &req.workspace_id, req.connection_id.as_deref(), req.repo_full_name.as_deref())
            .await
            .map_err(IpcError::internal)?;
        Ok(SyncResponse { result })
    });

    r.add("git:remote:linkWorkspace", |ctx: Ctx, req: LinkReq| async move {
        required("workspaceId", &req.workspace_id)?;
        required("connectionId", &req.connection_id)?;
        required("repoFullName", &req.repo_full_name)?;
        required("remoteUrl", &req.remote_url)?;
        if !remote::valid_repo_full_name(&req.repo_full_name) {
            return Err(IpcError::invalid("That repository name is not valid."));
        }
        workspace::require_active(&ctx, &req.workspace_id)?;
        let link = remote::link_workspace(&ctx.core.db, &req.workspace_id, &req.connection_id, &req.repo_full_name, &req.remote_url, req.default_branch.as_deref())
            .map_err(IpcError::internal)?;
        Ok(LinkResponse { success: true, link })
    });

    r.add("git:remote:getWorkspaceLink", |ctx: Ctx, req: WorkspaceReq| async move {
        req.validate()?;
        workspace::require_active(&ctx, &req.workspace_id)?;
        let link = remote::get_workspace_link(&ctx.core.db, &req.workspace_id).map_err(IpcError::internal)?;
        Ok(WorkspaceLinkResponse { link })
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    // Registration itself is covered by `--list-channels` / check-channel-parity.mjs: calling
    // `register` here would link the native dialog (comctl32 v6), which test binaries can't load.

    #[test]
    fn responses_use_contract_field_names() {
        let push = serde_json::to_value(PushResponse { summary: "s".into(), status: "pushed", approval_id: None, reason: None }).unwrap();
        assert_eq!(push, json!({ "summary": "s", "status": "pushed" }));
        let status = serde_json::to_value(StatusResponse { status: StatusResult::not_a_repo() }).unwrap();
        assert_eq!(status, json!({ "status": { "isGitRepo": false, "currentBranch": null, "trackingBranch": null, "ahead": 0, "behind": 0, "files": [] } }));
        let log = serde_json::to_value(LogResponse { commits: vec![], has_more: false }).unwrap();
        assert_eq!(log, json!({ "commits": [], "hasMore": false }));
        let eval = serde_json::to_value(ProtectionEvaluation { allowed: true, reasons: vec![], matched_rule: None }).unwrap();
        assert_eq!(eval, json!({ "allowed": true, "reasons": [], "matchedRule": null }));
    }

    #[test]
    fn requests_parse_camel_case_and_ignore_unknown_fields() {
        let req: PushReq = serde_json::from_value(json!({ "workspaceId": "w", "setUpstream": true, "actorType": "agent", "extra": 1 })).unwrap();
        assert_eq!((req.set_upstream, req.actor_type.as_deref()), (Some(true), Some("agent")));
        assert!(opt_one_of("actorType", &Some("robot".into()), &ACTOR_TYPES).is_err());
        assert!(not_option_like("Branch name", "--orphan").is_err());
        let clone: CloneReq = serde_json::from_value(json!({ "url": "https://x/y.git" })).unwrap();
        assert!(clone.parent_dir.is_none());
    }
}
