import React, { useState } from "react";
import { ArrowLeft, MoreHorizontal, ChevronDown, GitBranch, Plus, RefreshCw, ArrowUp, ArrowDown, ArrowRight, CloudDownload, CloudUpload, Upload, Minus, Check, X, GitPullRequest, GitMerge, ShieldCheck, Globe, FileDiff, MessageSquare, CheckCircle2, XCircle, Loader2, Search, Link2, KeyRound } from "lucide-react";
import { useGitStore } from "./gitStore";
import type { GitFileStatus } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Input, Textarea, Label } from "../components/ui/input";
import { Badge } from "../components/ui/badge";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Tooltip } from "../components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { EmptyState } from "../components/ui/empty-state";
import { fileIconFor } from "../workbench/fileIcons";
import { sentenceCase } from "../lib/format";

export const GitPanel: React.FC = () => {
  const {
    isGitRepo,
    currentBranch,
    trackingBranch,
    ahead,
    behind,
    files,
    branches,
    selectedDiff,
    commitMessage,
    taskIdInput,
    isCommitting,
    isInitializing,
    initRepository,
    isLoading,
    isSyncing,
    syncMessage,
    error,
    activeSubTab,
    pullRequests,
    selectedPullRequest,
    checks,
    reviewComments,
    protectionRules,
    pushApprovals,
    activePushApprovalId,
    setCommitMessage,
    setTaskIdInput,
    setActiveSubTab,
    stage,
    unstage,
    commit,
    switchBranch,
    loadDiff,
    closeDiff,
    refresh,
    fetch: fetchRemote,
    pull,
    push,
    createPullRequest,
    selectPullRequest,
    mergePullRequest,
    addReviewComment,
    resolveReviewComment,
    setBranchProtection,
    approvePush,
    rejectPush,
    remoteConnections,
    discoveredRepos,
    remoteRepoLink,
    isDiscoveringRepos,
    isSyncingRemote,
    remoteSyncResult,
    connectRemote,
    disconnectRemote,
    testRemoteConnection,
    discoverRemoteRepos,
    linkWorkspaceToRemote,
    syncRemoteMetadata,
  } = useGitStore();

  const [isCreatingBranch, setIsCreatingBranch] = useState(false);
  const [newBranchName, setNewBranchName] = useState("");
  const [showPushConfirm, setShowPushConfirm] = useState(false);
  const [showTaskLink, setShowTaskLink] = useState(false);

  // PR creation modal state
  const [showNewPrModal, setShowNewPrModal] = useState(false);
  const [newPrTitle, setNewPrTitle] = useState("");
  const [newPrDescription, setNewPrDescription] = useState("");
  const [newPrTarget, setNewPrTarget] = useState("main");
  const [newPrIsDraft, setNewPrIsDraft] = useState(false);
  const [newPrTaskId, setNewPrTaskId] = useState("");

  // Comment input state
  const [commentFilePath, setCommentFilePath] = useState("");
  const [commentLineNum, setCommentLineNum] = useState<number | undefined>(undefined);
  const [commentText, setCommentText] = useState("");

  // Branch protection rule form state
  const [newRulePattern, setNewRulePattern] = useState("");
  const [newRuleRequirePr, setNewRuleRequirePr] = useState(true);
  const [newRuleApprovals, setNewRuleApprovals] = useState(1);
  const [newRuleRequireChecks, setNewRuleRequireChecks] = useState(true);
  const [newRuleBlockForce, setNewRuleBlockForce] = useState(true);

  // Remote Git integration state (Section 50)
  const [showConnectModal, setShowConnectModal] = useState(false);
  const [connectProvider, setConnectProvider] = useState<"github" | "gitlab" | "bitbucket">("github");
  const [connectName, setConnectName] = useState("");
  const [connectAuthType, setConnectAuthType] = useState<"pat" | "oauth" | "app">("pat");
  const [connectToken, setConnectToken] = useState("");
  const [connectUsername, setConnectUsername] = useState("");
  const [connectInstanceUrl, setConnectInstanceUrl] = useState("");
  const [repoSearchQuery, setRepoSearchQuery] = useState("");


  if (!isGitRepo) {
    return (
      <div className="git-panel git-panel-empty" data-testid="git-panel">
        <EmptyState
          icon={<GitBranch />}
          title="No Git repository"
          description="Track changes, branches and commits for this folder by turning it into a Git repository."
          action={
            <Button
              variant="primary"
              size="sm"
              onClick={() => void initRepository()}
              disabled={isInitializing}
              data-testid="git-init-btn"
            >
              {isInitializing ? <Loader2 className="animate-spin" aria-hidden="true" /> : <GitBranch aria-hidden="true" />}
              {isInitializing ? "Initializing…" : "Initialize Repository"}
            </Button>
          }
        />
        {error ? (
          <p role="alert" className="px-4 text-center text-sm text-danger" data-testid="git-init-error">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  const stagedFiles = files.filter((f) => f.staged);
  const unstagedFiles = files.filter((f) => !f.staged);

  const handleStageAll = () => {
    void stage(["."]);
  };

  const handleUnstageAll = () => {
    void unstage(stagedFiles.map((f) => f.path));
  };

  const handleCommit = async (e: React.FormEvent) => {
    e.preventDefault();
    await commit();
  };

  const isPublishing = trackingBranch === null;

  const handleConfirmPush = async () => {
    setShowPushConfirm(false);
    await push(isPublishing);
  };

  const handleCreateBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBranchName.trim()) return;
    const ok = await switchBranch(newBranchName.trim(), true);
    if (ok) {
      setNewBranchName("");
      setIsCreatingBranch(false);
    }
  };

  const handleCreatePrSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPrTitle.trim() || !currentBranch) return;

    const ok = await createPullRequest({
      title: newPrTitle.trim(),
      ...(newPrDescription.trim() ? { description: newPrDescription.trim() } : {}),
      sourceBranch: currentBranch,
      targetBranch: newPrTarget,
      isDraft: newPrIsDraft,
      ...(newPrTaskId.trim() ? { taskId: newPrTaskId.trim() } : {}),
    });

    if (ok) {
      setShowNewPrModal(false);
      setNewPrTitle("");
      setNewPrDescription("");
      setNewPrTaskId("");
    }
  };

  const handleAddCommentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentText.trim() || !commentFilePath.trim() || !selectedPullRequest) return;

    const ok = await addReviewComment({
      prId: selectedPullRequest.prId,
      filePath: commentFilePath.trim(),
      ...(commentLineNum !== undefined ? { lineNumber: commentLineNum } : {}),
      content: commentText.trim(),
    });

    if (ok) {
      setCommentText("");
      setCommentFilePath("");
      setCommentLineNum(undefined);
    }
  };

  const handleCreateProtectionRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newRulePattern.trim()) return;

    await setBranchProtection({
      branchPattern: newRulePattern.trim(),
      requirePullRequest: newRuleRequirePr,
      requireApprovals: newRuleApprovals,
      requirePassingChecks: newRuleRequireChecks,
      blockForcePush: newRuleBlockForce,
    });

    setNewRulePattern("");
  };

  const handleConnectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!connectName.trim() || !connectToken.trim()) return;

    const ok = await connectRemote({
      provider: connectProvider,
      name: connectName.trim(),
      authType: connectAuthType,
      token: connectToken.trim(),
      ...(connectUsername.trim() ? { username: connectUsername.trim() } : {}),
      ...(connectInstanceUrl.trim() ? { instanceUrl: connectInstanceUrl.trim() } : {}),
    });

    if (ok) {
      setShowConnectModal(false);
      setConnectName("");
      setConnectToken("");
      setConnectUsername("");
      setConnectInstanceUrl("");
    }
  };

  const handleDiscoverSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const query = repoSearchQuery.trim();
    await discoverRemoteRepos(query ? { query } : undefined);
  };

  const statusBadge = (file: GitFileStatus) => {
    const spec =
      file.status === "added"
        ? { letter: "A", tone: "text-[var(--git-added)]", label: "Added" }
        : file.status === "deleted"
          ? { letter: "D", tone: "text-[var(--git-deleted)]", label: "Deleted" }
          : file.status === "untracked"
            ? { letter: "U", tone: "text-[var(--git-untracked)]", label: "Untracked" }
            : file.status === "conflicted"
              ? { letter: "!", tone: "text-[var(--git-conflict)]", label: "Conflicted" }
              : { letter: "M", tone: "text-[var(--git-modified)]", label: "Modified" };
    return (
      <span className={cn("git-badge w-3 shrink-0 text-center font-mono text-2xs font-semibold", spec.tone)} aria-label={spec.label} title={spec.label}>
        {spec.letter}
      </span>
    );
  };

  const fileRow = (file: GitFileStatus, staged: boolean) => {
    const name = file.path.split("/").pop() ?? file.path;
    const dir = file.path.includes("/") ? file.path.slice(0, file.path.lastIndexOf("/")) : "";
    const Icon = fileIconFor(name).icon;
    return (
      <li key={`${staged ? "staged" : "unstaged"}-${file.path}`} className="git-file-item group flex h-[22px] items-center gap-1.5 rounded-[3px] pl-5 pr-1 text-[13px] hover:bg-surface-hover">
        <button
          type="button"
          className="git-file-label flex min-w-0 flex-1 items-center gap-1.5 text-left outline-none focus-visible:shadow-[var(--focus-ring)]"
          onClick={() => void loadDiff(file.path, staged)}
          title={`${file.path} — open diff`}
          data-testid={`git-file-${file.path}`}
        >
          <Icon className="size-3.5 shrink-0 text-fg-subtle" aria-hidden="true" />
          <span className="git-file-path truncate text-fg">{name}</span>
          {dir ? <span className="truncate text-[12px] text-fg-muted">{dir}</span> : null}
        </button>
        {statusBadge(file)}
        <Tooltip content={staged ? "Unstage" : "Stage"}>
          <button
            type="button"
            className="git-btn-action flex size-5 items-center justify-center rounded-sm text-fg-subtle opacity-0 transition-ui hover:bg-surface-active hover:text-fg group-hover:opacity-100 focus-visible:opacity-100"
            onClick={() => void (staged ? unstage([file.path]) : stage([file.path]))}
            aria-label={staged ? `Unstage ${file.path}` : `Stage ${file.path}`}
            data-testid={staged ? undefined : `git-stage-${file.path}`}
          >
            {staged ? <Minus className="size-3.5" aria-hidden="true" /> : <Plus className="size-3.5" aria-hidden="true" />}
          </button>
        </Tooltip>
      </li>
    );
  };

  return (
    <div className="git-panel flex h-full min-h-0 flex-col" data-testid="git-panel">
      {/* VS Code-style toolbar: the view name lives in the side bar header; actions sit in "…". */}
      <div className="git-header flex h-[26px] shrink-0 items-center gap-0.5 px-2">
        {activeSubTab !== "changes" ? (
          <button
            type="button"
            className="inline-flex h-[22px] items-center gap-1 rounded-[3px] px-1 text-[13px] text-fg-muted hover:bg-surface-hover hover:text-fg"
            onClick={() => setActiveSubTab("changes")}
            data-testid="git-tab-changes"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            {activeSubTab === "pull_requests" ? "Pull Requests" : activeSubTab === "branch_protection" ? "Branch Protection" : "Remotes"}
          </button>
        ) : null}
        {isSyncing ? <span className="truncate text-[12px] text-fg-muted">Syncing…</span> : null}
        {(ahead > 0 || behind > 0) && activeSubTab === "changes" ? (
          <span className="git-sync-info inline-flex items-center gap-1 text-[12px] text-fg-muted" title={trackingBranch ?? ""}>
            {behind > 0 ? `${behind}↓` : null} {ahead > 0 ? `${ahead}↑` : null}
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-0.5">
          <Tooltip content="Commit (Ctrl+Enter)">
            <Button variant="ghost" size="icon-sm" aria-label="Commit" onClick={() => void commit()} disabled={stagedFiles.length === 0 || !commitMessage.trim() || isCommitting}>
              <Check />
            </Button>
          </Tooltip>
          <Tooltip content="Refresh">
            <Button variant="ghost" size="icon-sm" onClick={() => void refresh()} disabled={isLoading} aria-label="Refresh Git status">
              <RefreshCw className={cn(isLoading && "animate-spin-slow")} />
            </Button>
          </Tooltip>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-sm" aria-label="More source control actions" data-testid="git-more-actions">
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[230px]">
              <DropdownMenuItem onSelect={() => void pull()} disabled={isSyncing || isLoading} data-testid="git-pull-button">Pull</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setShowPushConfirm(true)} disabled={isSyncing || isLoading} data-testid="git-push-button">
                {isPublishing ? "Publish Branch" : "Push"}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void fetchRemote()} disabled={isSyncing || isLoading} data-testid="git-fetch-button">Fetch</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setIsCreatingBranch(true)}>Create Branch…</DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger data-testid="git-branch-menu">Checkout to…</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="max-h-[320px] overflow-auto">
                  {branches
                    .filter((b) => !b.isRemote)
                    .map((b) => (
                      <DropdownMenuItem key={b.name} onSelect={() => void switchBranch(b.name)} disabled={b.name === currentBranch}>
                        {b.name === currentBranch ? `${b.name} (current)` : b.name}
                      </DropdownMenuItem>
                    ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuItem onSelect={() => setShowTaskLink(true)} data-testid="git-link-task-item">Link Commit to Task…</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setActiveSubTab("pull_requests")} data-testid="git-tab-prs">
                Pull Requests{pullRequests.length ? ` (${pullRequests.length})` : ""}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setActiveSubTab("branch_protection")} data-testid="git-tab-protection">Branch Protection</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setActiveSubTab("remotes")} data-testid="git-tab-remotes">Remote Connections</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
      {syncMessage && !error && (
        <div className="git-sync-message mb-2 rounded-md border border-success/30 bg-success-bg px-2 py-1.5 text-xs text-success" data-testid="git-sync-message">
          {syncMessage}
        </div>
      )}
      {error && (
        <div className="git-error-banner mb-2 rounded-md border border-danger/30 bg-danger-bg px-2 py-1.5 text-xs text-danger" role="alert" data-testid="git-error-banner">
          {error}
        </div>
      )}

      {/* Push Approval Alert Banner */}
      {activePushApprovalId && (
        <div className="git-push-approval-alert mb-2 rounded-md border border-warn/40 bg-warn-bg p-2 text-xs" data-testid="git-push-approval-banner">
          <div className="mb-0.5 font-semibold text-fg">Push approval required</div>
          <p className="mb-2 text-fg-muted">A push to the remote requires explicit review authorization.</p>
          <div className="flex gap-1.5">
            <Button variant="success" size="xs" onClick={() => void approvePush(activePushApprovalId)} data-testid="git-approve-push-btn">
              <Check /> Approve push
            </Button>
            <Button variant="danger" size="xs" onClick={() => void rejectPush(activePushApprovalId)} data-testid="git-reject-push-btn">
              <X /> Reject
            </Button>
          </div>
        </div>
      )}

      {showPushConfirm && (
        <div className="git-push-confirm mb-2 rounded-md border border-warn/40 bg-warn-bg p-2 text-xs" data-testid="git-push-confirm" role="alertdialog" aria-label="Confirm push">
          <p className="font-medium text-fg">
            {isPublishing ? `Publish branch '${currentBranch}' to 'origin'?` : `Push branch '${currentBranch}' to '${trackingBranch}'?`}
          </p>
          <p className="git-push-confirm-detail mt-0.5 text-fg-muted">
            This uploads your local commits{ahead > 0 ? ` (${ahead})` : ""} to the remote repository.
          </p>
          <div className="git-push-confirm-actions mt-2 flex gap-1.5">
            <Button variant="primary" size="xs" onClick={() => void handleConfirmPush()} data-testid="git-push-confirm-yes">
              <CloudUpload /> {isPublishing ? "Publish" : "Push"}
            </Button>
            <Button variant="ghost" size="xs" onClick={() => setShowPushConfirm(false)} data-testid="git-push-confirm-cancel">
              Cancel
            </Button>
          </div>
        </div>
      )}

      {isCreatingBranch && (
        <form onSubmit={handleCreateBranch} className="git-new-branch-form mb-2 flex items-center gap-1">
          <Input size="sm" placeholder="New branch name…" value={newBranchName} onChange={(e) => setNewBranchName(e.target.value)} autoFocus aria-label="New branch name" />
          <Button variant="primary" size="sm" type="submit" disabled={!newBranchName.trim()}>
            Create
          </Button>
          <Button variant="ghost" size="sm" type="button" onClick={() => setIsCreatingBranch(false)}>
            Cancel
          </Button>
        </form>
      )}

      {/* VIEW 1: CHANGES (SOURCE CONTROL) */}
      {activeSubTab === "changes" && (
        <>
          <form onSubmit={handleCommit} className="git-commit-form mb-2 flex flex-col gap-1.5">
            {showTaskLink || taskIdInput ? (
              <Input
                size="sm"
                className="git-task-input"
                placeholder="Task to link (e.g. ORD-42)"
                value={taskIdInput}
                onChange={(e) => setTaskIdInput(e.target.value)}
                data-testid="git-task-id-input"
                aria-label="Task ID"
                autoFocus={showTaskLink && !taskIdInput}
              />
            ) : null}
            <Textarea
              className="git-commit-input min-h-[28px] max-h-[200px] resize-none overflow-auto py-1 text-[13px] [field-sizing:content] placeholder:truncate"
              placeholder={`Message (Ctrl+Enter to commit on '${currentBranch ?? "HEAD"}')`}
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              rows={1}
              data-testid="git-commit-input"
              aria-label="Commit message"
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void commit();
                }
              }}
            />
            <Button
              variant="primary"
              size="sm"
              type="submit"
              className="git-commit-button w-full"
              disabled={stagedFiles.length === 0 || !commitMessage.trim() || isCommitting}
              loading={isCommitting}
              data-testid="git-commit-button"
              title={stagedFiles.length === 0 ? "Stage changes to commit them" : undefined}
            >
              <Check /> {isCommitting ? "Committing…" : "Commit"}
            </Button>
          </form>

          {stagedFiles.length > 0 ? (
            <ScmGroup title="Staged Changes" count={stagedFiles.length} actionLabel="Unstage All Changes" actionIcon={<Minus />} onAction={handleUnstageAll} testId="git-staged-list">
              {stagedFiles.map((file) => fileRow(file, true))}
            </ScmGroup>
          ) : null}
          <ScmGroup
            title="Changes"
            count={unstagedFiles.length}
            actionLabel="Stage All Changes"
            actionIcon={<Plus />}
            onAction={unstagedFiles.length > 0 ? handleStageAll : undefined}
            actionTestId="git-stage-all"
            testId="git-unstaged-list"
          >
            {unstagedFiles.length === 0 ? <li className="px-2 py-[3px] text-[13px] text-fg-muted">No changes</li> : unstagedFiles.map((file) => fileRow(file, false))}
          </ScmGroup>
        </>
      )}

      {/* VIEW 2: PULL REQUESTS */}
      {activeSubTab === "pull_requests" && (
        <div className="git-pr-section flex flex-col gap-2" data-testid="git-pr-section">
          <div className="flex items-center gap-2">
            <span className="text-label">Pull Requests</span>
            <span className="text-2xs tabular-nums text-fg-subtle">{pullRequests.length}</span>
            <Button variant="primary" size="xs" className="ml-auto" onClick={() => setShowNewPrModal(true)} data-testid="git-new-pr-btn">
              <Plus /> New PR
            </Button>
          </div>

          {pullRequests.length === 0 ? (
            <EmptyState compact icon={<GitPullRequest />} title="No pull requests" description='Click "New PR" to propose changes from the current branch.' />
          ) : (
            <ul className="git-pr-list flex flex-col gap-1" aria-label="Pull requests">
              {pullRequests.map((pr) => {
                const isSelected = selectedPullRequest?.prId === pr.prId;
                return (
                  <li key={pr.prId}>
                    <button
                      type="button"
                      onClick={() => void selectPullRequest(pr.prId)}
                      className={cn(
                        "flex w-full flex-col gap-0.5 rounded-md border px-2 py-1.5 text-left transition-ui outline-none focus-visible:shadow-[var(--focus-ring)]",
                        isSelected ? "border-border-strong bg-surface-selected" : "border-border-subtle bg-surface-raised hover:bg-surface-hover",
                      )}
                      data-testid={`git-pr-item-${pr.number}`}
                    >
                      <span className="flex items-center gap-2">
                        <GitPullRequest className={cn("size-3.5 shrink-0", pr.status === "merged" ? "text-agent" : pr.status === "draft" ? "text-fg-subtle" : "text-success")} aria-hidden="true" />
                        <span className="truncate text-sm font-medium text-fg">
                          #{pr.number} {pr.title}
                        </span>
                        <Badge className="ml-auto" tone={pr.status === "merged" ? "agent" : pr.status === "draft" ? "neutral" : pr.status === "closed" ? "danger" : "success"}>
                          {sentenceCase(pr.status)}
                        </Badge>
                      </span>
                      <span className="flex items-center gap-1 font-mono text-2xs text-fg-subtle">
                        {pr.sourceBranch} <ArrowRight className="size-3" aria-hidden="true" /> {pr.targetBranch}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          {selectedPullRequest && (
            <div className="git-pr-detail rounded-md border border-border bg-surface-raised p-2" data-testid="git-pr-detail-pane">
              <div className="mb-2 flex items-center gap-2">
                <span className="text-sm font-semibold text-fg">PR #{selectedPullRequest.number}</span>
                <Badge tone={selectedPullRequest.status === "merged" ? "agent" : selectedPullRequest.status === "draft" ? "neutral" : "success"}>{sentenceCase(selectedPullRequest.status)}</Badge>
                <Button variant="ghost" size="icon-sm" className="ml-auto" onClick={() => void selectPullRequest(null)} aria-label="Close pull request details">
                  <X />
                </Button>
              </div>
              <dl className="mb-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
                <dt className="text-fg-subtle">Title</dt>
                <dd className="text-fg">{selectedPullRequest.title}</dd>
                <dt className="text-fg-subtle">Branches</dt>
                <dd className="font-mono text-fg-muted">
                  {selectedPullRequest.sourceBranch} → {selectedPullRequest.targetBranch}
                </dd>
                <dt className="text-fg-subtle">Status</dt>
                <dd className="text-fg-muted">{selectedPullRequest.status}</dd>
              </dl>

              {selectedPullRequest.status === "open" && (
                <div className="mb-3">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={async () => {
                      const res = await mergePullRequest(selectedPullRequest.prId);
                      alert(res.message);
                    }}
                    data-testid="git-merge-pr-btn"
                  >
                    <GitMerge /> Merge Pull Request
                  </Button>
                </div>
              )}

              <div className="border-t border-border-subtle pt-2">
                <div className="flex items-center gap-2">
                  <span className="text-label">Review comments</span>
                  <span className="text-2xs tabular-nums text-fg-subtle">{reviewComments.length}</span>
                </div>
                <ul className="my-1.5 flex max-h-32 flex-col gap-1 overflow-auto">
                  {reviewComments.map((c) => (
                    <li key={c.commentId} className="rounded-sm border border-border-subtle bg-surface-sunken px-2 py-1 text-xs" data-testid={`git-comment-${c.commentId}`}>
                      <div className="flex items-center gap-1 font-mono text-2xs text-fg-subtle">
                        <MessageSquare className="size-3" aria-hidden="true" />
                        {c.filePath}
                        {c.lineNumber ? `:${c.lineNumber}` : ""}
                        <Badge className="ml-auto" tone={c.status === "pending" ? "warn" : "success"} size="sm">
                          {sentenceCase(c.status)}
                        </Badge>
                      </div>
                      <div className="mt-0.5 text-fg">{c.content}</div>
                      {c.status === "pending" && (
                        <Button variant="ghost" size="xs" className="mt-1" onClick={() => void resolveReviewComment(c.commentId, true)}>
                          <Check /> Resolve
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>

                <form onSubmit={handleAddCommentSubmit} className="flex flex-col gap-1">
                  <Input size="sm" className="font-mono" placeholder="File path" value={commentFilePath} onChange={(e) => setCommentFilePath(e.target.value)} data-testid="git-comment-file-input" aria-label="Comment file path" />
                  <Textarea className="text-sm" placeholder="Review comment" value={commentText} onChange={(e) => setCommentText(e.target.value)} rows={2} data-testid="git-comment-content-input" aria-label="Review comment" />
                  <Button variant="secondary" size="sm" type="submit" className="self-start" disabled={!commentText.trim() || !commentFilePath.trim()} data-testid="git-add-comment-btn">
                    <MessageSquare /> Add Comment
                  </Button>
                </form>
              </div>
            </div>
          )}

          <Dialog open={showNewPrModal} onOpenChange={setShowNewPrModal}>
            <DialogContent size="md" data-testid="git-new-pr-modal" aria-describedby="git-new-pr-desc">
              <DialogHeader>
                <DialogTitle>Create Pull Request</DialogTitle>
                <DialogDescription id="git-new-pr-desc">Propose the current branch for review. Leave the description empty to auto-synthesize it from commits.</DialogDescription>
              </DialogHeader>
              <form onSubmit={handleCreatePrSubmit} className="contents">
                <DialogBody className="flex flex-col gap-3">
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="git-pr-title-input">PR Title</Label>
                    <Input id="git-pr-title-input" value={newPrTitle} onChange={(e) => setNewPrTitle(e.target.value)} placeholder="e.g. Implement Section 49: Git Maturity" data-testid="git-pr-title-input" autoFocus />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div className="flex flex-col gap-1">
                      <Label>Source Branch</Label>
                      <Input value={currentBranch ?? ""} disabled className="font-mono" aria-label="Source branch" />
                    </div>
                    <div className="flex flex-col gap-1">
                      <Label htmlFor="git-pr-target-input">Target Branch</Label>
                      <Input id="git-pr-target-input" value={newPrTarget} onChange={(e) => setNewPrTarget(e.target.value)} className="font-mono" data-testid="git-pr-target-input" />
                    </div>
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="git-pr-task-input">Linked Task ID</Label>
                    <Input id="git-pr-task-input" value={newPrTaskId} onChange={(e) => setNewPrTaskId(e.target.value)} placeholder="e.g. ORD-42" className="font-mono" data-testid="git-pr-task-input" />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="git-pr-desc-input">Description</Label>
                    <Textarea id="git-pr-desc-input" value={newPrDescription} onChange={(e) => setNewPrDescription(e.target.value)} placeholder="Auto-generated changelog and task summary will be used if left blank" rows={3} data-testid="git-pr-desc-input" />
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-sm text-fg-muted" htmlFor="isDraftPr">
                    <input type="checkbox" id="isDraftPr" checked={newPrIsDraft} onChange={(e) => setNewPrIsDraft(e.target.checked)} data-testid="git-pr-draft-checkbox" className="size-3.5 accent-[var(--primary)]" />
                    Create as draft pull request
                  </label>
                </DialogBody>
                <DialogFooter>
                  <Button variant="ghost" type="button" onClick={() => setShowNewPrModal(false)}>
                    Cancel
                  </Button>
                  <Button variant="primary" type="submit" className="git-commit-button" disabled={!newPrTitle.trim()} data-testid="git-pr-submit-btn">
                    <GitPullRequest /> Create PR
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>
        </div>
      )}

      {/* VIEW 3: BRANCH PROTECTION & CHECKS */}
      {activeSubTab === "branch_protection" && (
        <div className="git-protection-section flex flex-col gap-3" data-testid="git-protection-section">
          <div>
            <div className="mb-1.5 flex items-center gap-2">
              <span className="text-label">Branch protection</span>
              <span className="text-2xs tabular-nums text-fg-subtle">{protectionRules.length}</span>
            </div>
            {protectionRules.length === 0 ? (
              <p className="text-xs text-fg-subtle">No branch protection rules configured.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {protectionRules.map((rule) => (
                  <li key={rule.ruleId} className="rounded-md border border-border-subtle bg-surface-raised px-2 py-1.5 text-xs" data-testid={`git-rule-${rule.branchPattern}`}>
                    <div className="flex items-center gap-1.5 font-mono text-fg">
                      <ShieldCheck className="size-3.5 text-live" aria-hidden="true" />
                      <span className="text-fg-subtle">Pattern: </span>
                      {rule.branchPattern}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1">
                      <Badge tone={rule.requirePullRequest ? "live" : "neutral"}>PR {rule.requirePullRequest ? "required" : "optional"}</Badge>
                      <Badge tone="outline">{rule.requireApprovals} approvals</Badge>
                      <Badge tone={rule.requirePassingChecks ? "success" : "neutral"}>checks {rule.requirePassingChecks ? "required" : "optional"}</Badge>
                      <Badge tone={rule.blockForcePush ? "danger" : "neutral"}>force push {rule.blockForcePush ? "blocked" : "allowed"}</Badge>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <form onSubmit={handleCreateProtectionRule} className="flex flex-col gap-2 rounded-md border border-border-subtle bg-surface-raised p-2">
            <span className="text-label">Add rule</span>
            <Input size="sm" className="font-mono" placeholder="Branch pattern (e.g. main, release/*)" value={newRulePattern} onChange={(e) => setNewRulePattern(e.target.value)} data-testid="git-rule-pattern-input" aria-label="Branch pattern" />
            <div className="flex flex-col gap-1 text-xs text-fg-muted">
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="size-3.5 accent-[var(--primary)]" checked={newRuleRequirePr} onChange={(e) => setNewRuleRequirePr(e.target.checked)} />
                Require pull request (block direct push)
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="size-3.5 accent-[var(--primary)]" checked={newRuleRequireChecks} onChange={(e) => setNewRuleRequireChecks(e.target.checked)} />
                Require passing checks before push/merge
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <input type="checkbox" className="size-3.5 accent-[var(--primary)]" checked={newRuleBlockForce} onChange={(e) => setNewRuleBlockForce(e.target.checked)} />
                Block force push
              </label>
            </div>
            <Button variant="primary" size="sm" type="submit" className="self-start" disabled={!newRulePattern.trim()} data-testid="git-save-rule-btn">
              <ShieldCheck /> Save Rule
            </Button>
          </form>

          <div>
            <div className="mb-1.5 flex items-center gap-2">
              <span className="text-label">Latest checks</span>
              <span className="text-2xs tabular-nums text-fg-subtle">{checks.length}</span>
            </div>
            {checks.length === 0 ? (
              <p className="text-xs text-fg-subtle">No checks recorded on the current commit yet.</p>
            ) : (
              <ul className="flex flex-col gap-px">
                {checks.map((chk) => (
                  <li key={chk.checkId} className="flex h-6 items-center gap-2 rounded-sm px-2 text-xs hover:bg-surface-hover" data-testid={`git-check-${chk.name}`}>
                    {chk.status === "success" ? (
                      <CheckCircle2 className="size-3.5 text-success" aria-hidden="true" />
                    ) : chk.status === "failure" ? (
                      <XCircle className="size-3.5 text-danger" aria-hidden="true" />
                    ) : (
                      <Loader2 className="size-3.5 animate-spin-slow text-warn" aria-hidden="true" />
                    )}
                    <span className="truncate text-fg">{chk.name}</span>
                    <Badge className="ml-auto" tone={chk.status === "success" ? "success" : chk.status === "failure" ? "danger" : "warn"}>
                      {sentenceCase(chk.status)}
                    </Badge>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {/* VIEW 4: Remote Git Providers & Repository Discovery */}
      {activeSubTab === "remotes" && (
        <div className="git-remotes-view flex flex-col gap-3" data-testid="git-remotes-view">
          <div className="rounded-md border border-border-subtle bg-surface-raised p-2" data-testid="git-remote-link-card">
            <div className="mb-1 flex items-center gap-2">
              <Globe className="size-3.5 text-live" aria-hidden="true" />
              <span className="text-label">Linked remote repository</span>
              {remoteRepoLink && (
                <Button variant="ghost" size="xs" className="ml-auto" onClick={() => void syncRemoteMetadata()} disabled={isSyncingRemote} loading={isSyncingRemote} data-testid="git-sync-remote-btn">
                  <RefreshCw /> Sync Metadata
                </Button>
              )}
            </div>
            {remoteRepoLink ? (
              <div className="text-xs text-fg-muted">
                <div className="font-mono font-semibold text-fg">{remoteRepoLink.repoFullName}</div>
                <div className="truncate text-2xs text-fg-subtle">
                  Default branch: {remoteRepoLink.defaultBranch} · {remoteRepoLink.remoteUrl}
                </div>
                {remoteSyncResult && (
                  <div className="mt-1 text-2xs text-success" data-testid="git-sync-summary">
                    Synced {remoteSyncResult.syncedPrs} PRs, {remoteSyncResult.syncedChecks} checks.
                  </div>
                )}
              </div>
            ) : (
              <p className="text-xs text-fg-subtle">No remote repository linked. Connect an account below and link a discovered repo.</p>
            )}
          </div>

          <div>
            <div className="mb-1.5 flex items-center gap-2">
              <span className="text-label">Connected accounts</span>
              <span className="text-2xs tabular-nums text-fg-subtle">{remoteConnections.length}</span>
              <Button variant="primary" size="xs" className="ml-auto" onClick={() => setShowConnectModal(true)} data-testid="git-connect-account-btn">
                <Plus /> Connect Account
              </Button>
            </div>
            {remoteConnections.length === 0 ? (
              <p className="text-xs text-fg-subtle">No remote git provider accounts connected.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {remoteConnections.map((conn) => (
                  <li key={conn.id} className="flex items-center gap-2 rounded-md border border-border-subtle bg-surface-raised px-2 py-1.5 text-xs" data-testid={`git-connection-${conn.name}`}>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 font-medium text-fg">
                        <Badge tone="outline">{conn.provider}</Badge>
                        <span className="truncate">{conn.name}</span>
                      </div>
                      <div className="mt-0.5 text-2xs text-fg-subtle">
                        Auth: {conn.authType} · Status: <span className={conn.status === "connected" ? "text-success" : "text-danger"}>{conn.status}</span>
                      </div>
                    </div>
                    <Button variant="ghost" size="xs" onClick={() => void testRemoteConnection(conn.id)} title="Test Connection" data-testid={`git-test-conn-${conn.id}`}>
                      Test
                    </Button>
                    <Button variant="danger" size="xs" onClick={() => void disconnectRemote(conn.id)} title="Disconnect Account" data-testid={`git-disconnect-conn-${conn.id}`}>
                      Disconnect
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div>
            <span className="text-label mb-1.5 block">Repository discovery</span>
            <form onSubmit={handleDiscoverSubmit} className="mb-2 flex items-center gap-1">
              <Input size="sm" placeholder="Search remote repositories" value={repoSearchQuery} onChange={(e) => setRepoSearchQuery(e.target.value)} data-testid="git-repo-search-input" aria-label="Repository search" leading={<Search />} />
              <Button variant="secondary" size="sm" type="submit" disabled={isDiscoveringRepos} loading={isDiscoveringRepos} data-testid="git-discover-repos-btn">
                Discover
              </Button>
            </form>
            {discoveredRepos.length > 0 && (
              <ul className="flex flex-col gap-1">
                {discoveredRepos.map((repo) => (
                  <li key={`${repo.connectionId}-${repo.id}`} className="flex items-center gap-2 rounded-md border border-border-subtle bg-surface-raised px-2 py-1.5 text-xs" data-testid={`git-discovered-repo-${repo.name}`}>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono font-semibold text-fg">{repo.fullName}</div>
                      <div className="truncate text-2xs text-fg-subtle">
                        {repo.description || "No description"} · {repo.defaultBranch} · {repo.isPrivate ? "Private" : "Public"}
                      </div>
                    </div>
                    <Button
                      variant="success"
                      size="xs"
                      onClick={() =>
                        void linkWorkspaceToRemote({
                          connectionId: repo.connectionId,
                          repoFullName: repo.fullName,
                          remoteUrl: repo.cloneUrlHttp,
                          defaultBranch: repo.defaultBranch,
                        })
                      }
                      data-testid={`git-link-repo-${repo.name}`}
                    >
                      <Link2 /> Link
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <Dialog open={showConnectModal} onOpenChange={setShowConnectModal}>
        <DialogContent size="sm" data-testid="git-connect-modal" aria-describedby="git-connect-desc">
          <DialogHeader>
            <DialogTitle>Connect Remote Provider</DialogTitle>
            <DialogDescription id="git-connect-desc">Tokens are stored in the OS credential store, never in the workspace.</DialogDescription>
          </DialogHeader>
          <form onSubmit={handleConnectSubmit} className="contents">
            <DialogBody className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="git-connect-provider-select">Provider</Label>
                <select
                  id="git-connect-provider-select"
                  value={connectProvider}
                  onChange={(e) => setConnectProvider(e.target.value as "github" | "gitlab" | "bitbucket")}
                  className="h-8 w-full rounded-md border border-border bg-surface-sunken px-2 text-md text-fg hover:border-border-strong"
                  data-testid="git-connect-provider-select"
                >
                  <option value="github">GitHub</option>
                  <option value="gitlab">GitLab</option>
                  <option value="bitbucket">Bitbucket</option>
                </select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="git-connect-name-input">Connection Name</Label>
                <Input id="git-connect-name-input" placeholder="e.g. My GitHub Account" value={connectName} onChange={(e) => setConnectName(e.target.value)} data-testid="git-connect-name-input" required />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="git-connect-auth-select">Auth Type</Label>
                <select
                  id="git-connect-auth-select"
                  value={connectAuthType}
                  onChange={(e) => setConnectAuthType(e.target.value as "pat" | "oauth" | "app")}
                  className="h-8 w-full rounded-md border border-border bg-surface-sunken px-2 text-md text-fg hover:border-border-strong"
                  data-testid="git-connect-auth-select"
                >
                  <option value="pat">Personal Access Token (PAT)</option>
                  <option value="oauth">OAuth / App Token</option>
                  <option value="app">App Password</option>
                </select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="git-connect-token-input">Personal Access Token / Secret</Label>
                <Input id="git-connect-token-input" type="password" placeholder="Enter token securely" value={connectToken} onChange={(e) => setConnectToken(e.target.value)} data-testid="git-connect-token-input" required leading={<KeyRound />} />
              </div>
              {connectProvider === "bitbucket" && (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="git-connect-username-input">Bitbucket Username</Label>
                  <Input id="git-connect-username-input" placeholder="Username" value={connectUsername} onChange={(e) => setConnectUsername(e.target.value)} data-testid="git-connect-username-input" />
                </div>
              )}
              {connectProvider !== "bitbucket" && (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="git-connect-instance-url-input">Custom Instance URL (optional)</Label>
                  <Input id="git-connect-instance-url-input" placeholder="https://gitlab.example.com or GitHub Enterprise" value={connectInstanceUrl} onChange={(e) => setConnectInstanceUrl(e.target.value)} data-testid="git-connect-instance-url-input" />
                </div>
              )}
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" type="button" onClick={() => setShowConnectModal(false)}>
                Cancel
              </Button>
              <Button variant="primary" type="submit" disabled={!connectName.trim() || !connectToken.trim()} data-testid="git-connect-submit-btn">
                <Link2 /> Save Connection
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      </div>

      {/* Diff viewer */}
      <Dialog open={!!selectedDiff} onOpenChange={(open) => { if (!open) closeDiff(); }}>
        {selectedDiff && (
          <DialogContent size="xl" className="git-diff-modal h-[min(80vh,720px)]" data-testid="git-diff-modal" aria-describedby="git-diff-desc">
            <DialogHeader className="git-diff-header">
              <DialogTitle className="flex items-center gap-2 font-mono text-sm">
                <FileDiff className="size-4 text-live" aria-hidden="true" />
                {selectedDiff.path ?? "Workspace"}
                <Badge tone={selectedDiff.staged ? "live" : "neutral"}>{selectedDiff.staged ? "Staged" : "Working tree"}</Badge>
              </DialogTitle>
              <DialogDescription id="git-diff-desc">Unified diff from git. Added lines are green, removed lines are red.</DialogDescription>
            </DialogHeader>
            <DialogBody className="bg-surface-terminal p-0">
              <pre className="git-diff-content m-0 p-3 font-mono text-2xs leading-relaxed text-fg-muted" data-testid="git-diff-viewer">
                {selectedDiff.content
                  ? selectedDiff.content.split("\n").map((line, i) => (
                      <span
                        key={i}
                        className={cn(
                          "block whitespace-pre",
                          line.startsWith("+") && !line.startsWith("+++") && "bg-success-bg text-success",
                          line.startsWith("-") && !line.startsWith("---") && "bg-danger-bg text-danger",
                          line.startsWith("@@") && "text-info",
                          (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) && "text-fg-subtle",
                        )}
                      >
                        {line || " "}
                      </span>
                    ))
                  : "No textual diff."}
              </pre>
            </DialogBody>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
};

/** A VS Code SCM resource group: collapsible header with a count badge and a hover action. */
function ScmGroup({
  title,
  count,
  actionLabel,
  actionIcon,
  onAction,
  actionTestId,
  testId,
  children,
}: {
  title: string;
  count: number;
  actionLabel: string;
  actionIcon: React.ReactElement;
  onAction?: (() => void) | undefined;
  actionTestId?: string;
  testId: string;
  children: React.ReactNode;
}): JSX.Element {
  const [open, setOpen] = useState(true);
  return (
    <div className="git-section">
      <div className="git-section-header group flex h-[22px] items-center gap-1 rounded-[3px] pr-1 text-[13px] hover:bg-surface-hover">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-1 text-left font-semibold text-fg outline-none" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <ChevronDown className={cn("size-4 shrink-0 text-fg-muted transition-transform", !open && "-rotate-90")} aria-hidden="true" />
          <span className="truncate">{title}</span>
        </button>
        {onAction ? (
          <Tooltip content={actionLabel}>
            <button
              type="button"
              className="flex size-5 items-center justify-center rounded-[3px] text-fg-muted opacity-0 hover:bg-surface-active hover:text-fg group-hover:opacity-100 focus-visible:opacity-100 [&>svg]:size-4"
              onClick={onAction}
              aria-label={actionLabel}
              data-testid={actionTestId}
            >
              {actionIcon}
            </button>
          </Tooltip>
        ) : null}
        <span className="ml-1 min-w-[18px] rounded-full bg-[var(--badge-bg)] px-1.5 text-center text-[11px] leading-[18px] text-[var(--badge-fg)]">{count}</span>
      </div>
      {open ? (
        <ul className="git-file-list flex flex-col" data-testid={testId}>
          {children}
        </ul>
      ) : null}
    </div>
  );
}
