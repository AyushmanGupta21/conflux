import { create } from "zustand";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import type {
  GitBranchInfo,
  GitFileStatus,
  GitStatusResult,
  GitPullRequest,
  GitPullRequestStatus,
  GitCheckRun,
  GitCheckStatus,
  GitReviewComment,
  GitBranchProtectionRule,
  GitPushApproval,
  GitRemoteConnection,
  GitRemoteRepository,
  GitRemoteRepoLink,
  GitRemoteSyncResult,
  GitRemoteProviderType,
  GitRemoteAuthType,
} from "@conflux/ipc";

export interface SelectedDiff {
  path?: string | undefined;
  staged?: boolean | undefined;
  content: string;
}

export type GitSubTab = "changes" | "pull_requests" | "branch_protection" | "remotes";

interface GitState {
  workspaceId: string | null;
  isGitRepo: boolean;
  currentBranch: string | null;
  trackingBranch: string | null;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
  branches: GitBranchInfo[];
  selectedDiff: SelectedDiff | null;
  commitMessage: string;
  taskIdInput: string;
  isCommitting: boolean;
  isInitializing: boolean;
  isLoading: boolean;
  isSyncing: boolean;
  syncMessage: string | null;
  error: string | null;

  // Git Maturity state (Section 49)
  activeSubTab: GitSubTab;
  pullRequests: GitPullRequest[];
  selectedPullRequest: GitPullRequest | null;
  checks: GitCheckRun[];
  allChecksPassed: boolean;
  reviewComments: GitReviewComment[];
  protectionRules: GitBranchProtectionRule[];
  pushApprovals: GitPushApproval[];
  activePushApprovalId: string | null;

  setWorkspace: (workspaceId: string | null) => void;
  setCommitMessage: (message: string) => void;
  setTaskIdInput: (taskId: string) => void;
  setActiveSubTab: (tab: GitSubTab) => void;
  refresh: () => Promise<void>;
  stage: (paths: string[]) => Promise<void>;
  unstage: (paths: string[]) => Promise<void>;
  commit: () => Promise<boolean>;
  initRepository: () => Promise<boolean>;
  switchBranch: (branchName: string, createNew?: boolean) => Promise<boolean>;
  loadDiff: (path?: string, staged?: boolean) => Promise<void>;
  closeDiff: () => void;
  fetch: () => Promise<void>;
  pull: () => Promise<void>;
  push: (setUpstream?: boolean) => Promise<boolean>;

  // PR actions
  loadPullRequests: () => Promise<void>;
  selectPullRequest: (prId: string | null) => Promise<void>;
  createPullRequest: (params: {
    title: string;
    description?: string;
    sourceBranch: string;
    targetBranch?: string;
    isDraft?: boolean;
    taskId?: string;
  }) => Promise<boolean>;
  updatePullRequest: (
    prId: string,
    updates: {
      title?: string;
      description?: string;
      status?: GitPullRequestStatus;
      isDraft?: boolean;
    },
  ) => Promise<boolean>;
  mergePullRequest: (prId: string) => Promise<{ success: boolean; message: string }>;

  // Review comments
  loadReviewComments: (prId?: string, commitSha?: string) => Promise<void>;
  addReviewComment: (params: {
    prId?: string;
    commitSha?: string;
    filePath: string;
    lineNumber?: number;
    content: string;
  }) => Promise<boolean>;
  resolveReviewComment: (commentId: string, resolved?: boolean) => Promise<void>;

  // Checks & Branch Protection
  loadChecks: (commitSha: string) => Promise<void>;
  recordCheckRun: (params: {
    commitSha: string;
    name: string;
    status: GitCheckStatus;
    conclusion?: string;
  }) => Promise<void>;
  loadBranchProtections: () => Promise<void>;
  setBranchProtection: (params: {
    branchPattern: string;
    requirePullRequest?: boolean;
    requireApprovals?: number;
    requirePassingChecks?: boolean;
    blockForcePush?: boolean;
  }) => Promise<void>;

  // Push Approvals
  loadPushApprovals: () => Promise<void>;
  approvePush: (pushApprovalId: string) => Promise<void>;
  rejectPush: (pushApprovalId: string) => Promise<void>;

  // Remote Git Integration state (Section 50)
  remoteConnections: GitRemoteConnection[];
  discoveredRepos: GitRemoteRepository[];
  remoteRepoLink: GitRemoteRepoLink | null;
  isDiscoveringRepos: boolean;
  isSyncingRemote: boolean;
  remoteSyncResult: GitRemoteSyncResult | null;

  fetchRemoteConnections: () => Promise<void>;
  connectRemote: (params: {
    provider: GitRemoteProviderType;
    name: string;
    authType: GitRemoteAuthType;
    token: string;
    username?: string;
    instanceUrl?: string;
  }) => Promise<boolean>;
  disconnectRemote: (connectionId: string) => Promise<boolean>;
  testRemoteConnection: (connectionId: string) => Promise<{ ok: boolean; message?: string }>;
  discoverRemoteRepos: (options?: {
    connectionId?: string;
    query?: string;
    visibility?: "all" | "public" | "private";
  }) => Promise<void>;
  linkWorkspaceToRemote: (params: {
    connectionId: string;
    repoFullName: string;
    remoteUrl: string;
    defaultBranch?: string;
  }) => Promise<boolean>;
  fetchWorkspaceLink: () => Promise<void>;
  syncRemoteMetadata: () => Promise<boolean>;
}

export const useGitStore = create<GitState>((set, get) => ({
  workspaceId: null,
  isGitRepo: false,
  currentBranch: null,
  trackingBranch: null,
  ahead: 0,
  behind: 0,
  files: [],
  branches: [],
  selectedDiff: null,
  commitMessage: "",
  taskIdInput: "",
  isCommitting: false,
  isInitializing: false,
  isLoading: false,
  isSyncing: false,
  syncMessage: null,
  error: null,

  activeSubTab: "changes",
  pullRequests: [],
  selectedPullRequest: null,
  checks: [],
  allChecksPassed: true,
  reviewComments: [],
  protectionRules: [],
  pushApprovals: [],
  activePushApprovalId: null,
  remoteConnections: [],
  discoveredRepos: [],
  remoteRepoLink: null,
  isDiscoveringRepos: false,
  isSyncingRemote: false,
  remoteSyncResult: null,

  setWorkspace: (workspaceId) => {
    const prev = get().workspaceId;
    if (prev === workspaceId) return;
    set({
      workspaceId,
      isGitRepo: false,
      currentBranch: null,
      trackingBranch: null,
      ahead: 0,
      behind: 0,
      files: [],
      branches: [],
      selectedDiff: null,
      commitMessage: "",
      taskIdInput: "",
      error: null,
      syncMessage: null,
      activeSubTab: "changes",
      pullRequests: [],
      selectedPullRequest: null,
      checks: [],
      allChecksPassed: true,
      reviewComments: [],
      protectionRules: [],
      pushApprovals: [],
      activePushApprovalId: null,
      remoteConnections: [],
      discoveredRepos: [],
      remoteRepoLink: null,
      isDiscoveringRepos: false,
      isSyncingRemote: false,
      remoteSyncResult: null,
    });
    if (workspaceId) {
      void get().refresh();
      void get().loadPullRequests();
      void get().loadBranchProtections();
      void get().loadPushApprovals();
      void get().fetchRemoteConnections();
      void get().fetchWorkspaceLink();
    }
  },

  setCommitMessage: (commitMessage) => set({ commitMessage }),
  setTaskIdInput: (taskIdInput) => set({ taskIdInput }),
  setActiveSubTab: (activeSubTab) => set({ activeSubTab }),

  refresh: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    set({ isLoading: true, error: null });

    const statusRes = await window.conflux.git.getStatus({ workspaceId });
    if (!statusRes.ok) {
      set({ isLoading: false, error: statusRes.error.message });
      return;
    }

    const { isGitRepo, currentBranch, trackingBranch, ahead, behind, files } = statusRes.data.status;

    let branches: GitBranchInfo[] = [];
    if (isGitRepo) {
      const branchRes = await window.conflux.git.listBranches({ workspaceId });
      if (branchRes.ok) {
        branches = branchRes.data.branches;
      }
    }

    set({
      isGitRepo,
      currentBranch,
      trackingBranch,
      ahead,
      behind,
      files,
      branches,
      isLoading: false,
    });
  },

  stage: async (paths) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;
    const res = await window.conflux.git.stage({ workspaceId, paths });
    if (res.ok) {
      await get().refresh();
    } else {
      set({ error: res.error.message });
    }
  },

  unstage: async (paths) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;
    const res = await window.conflux.git.unstage({ workspaceId, paths });
    if (res.ok) {
      await get().refresh();
    } else {
      set({ error: res.error.message });
    }
  },

  initRepository: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId || get().isInitializing) return false;

    set({ isInitializing: true, error: null });
    const res = await window.conflux.git.init({ workspaceId });
    if (!res.ok) {
      set({ isInitializing: false, error: res.error.message });
      return false;
    }
    // Keep the explorer/title bar in step with the new repository.
    useWorkspaceStore.setState((state) =>
      state.workspace && state.workspace.workspaceId === workspaceId
        ? { workspace: { ...state.workspace, gitRoot: res.data.gitRoot } }
        : {},
    );
    set({ isInitializing: false });
    await get().refresh();
    return true;
  },

  commit: async () => {
    const { workspaceId, commitMessage, taskIdInput } = get();
    if (!workspaceId || !commitMessage.trim()) return false;

    set({ isCommitting: true, error: null });
    const payload: { workspaceId: string; message: string; taskId?: string } = {
      workspaceId,
      message: commitMessage.trim(),
    };
    if (taskIdInput.trim()) {
      payload.taskId = taskIdInput.trim();
    }

    const res = await window.conflux.git.commit(payload);
    if (res.ok) {
      set({ commitMessage: "", isCommitting: false });
      await get().refresh();
      return true;
    } else {
      set({ isCommitting: false, error: res.error.message });
      return false;
    }
  },

  switchBranch: async (branchName, createNew) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return false;

    set({ isLoading: true, error: null });
    const res = await window.conflux.git.switchBranch({ workspaceId, branchName, createNew });
    if (res.ok) {
      await get().refresh();
      return true;
    } else {
      set({ isLoading: false, error: res.error.message });
      return false;
    }
  },

  loadDiff: async (path, staged) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.getDiff({ workspaceId, relativePath: path, staged });
    if (res.ok) {
      set({ selectedDiff: { path, staged, content: res.data.diff } });
    } else {
      set({ error: res.error.message });
    }
  },

  closeDiff: () => set({ selectedDiff: null }),

  fetch: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;
    set({ isSyncing: true, error: null, syncMessage: null });
    const res = await window.conflux.git.fetch({ workspaceId });
    if (res.ok) {
      set({ isSyncing: false, syncMessage: "Fetched from remote." });
      await get().refresh();
    } else {
      set({ isSyncing: false, error: res.error.message });
    }
  },

  pull: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;
    set({ isSyncing: true, error: null, syncMessage: null });
    const res = await window.conflux.git.pull({ workspaceId });
    if (res.ok) {
      set({ isSyncing: false, syncMessage: res.data.summary });
      await get().refresh();
    } else {
      set({ isSyncing: false, error: res.error.message });
    }
  },

  push: async (setUpstream) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return false;
    set({ isSyncing: true, error: null, syncMessage: null });
    const res = await window.conflux.git.push({ workspaceId, setUpstream });
    if (res.ok) {
      const data = res.data;
      if (data.status === "approval_required") {
        set({
          isSyncing: false,
          activePushApprovalId: data.approvalId ?? null,
          syncMessage: data.summary,
        });
        await get().loadPushApprovals();
        return false;
      } else if (data.status === "blocked") {
        set({
          isSyncing: false,
          error: data.reason || data.summary,
        });
        return false;
      } else {
        set({ isSyncing: false, syncMessage: data.summary, activePushApprovalId: null });
        await get().refresh();
        return true;
      }
    } else {
      set({ isSyncing: false, error: res.error.message });
      return false;
    }
  },

  loadPullRequests: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;
    const res = await window.conflux.git.getPullRequests({ workspaceId });
    if (res.ok) {
      set({ pullRequests: res.data.pullRequests });
    }
  },

  selectPullRequest: async (prId) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId || !prId) {
      set({ selectedPullRequest: null });
      return;
    }

    const res = await window.conflux.git.getPullRequestDetails({ workspaceId, prId });
    if (res.ok) {
      set({
        selectedPullRequest: res.data.pullRequest,
        checks: res.data.checks,
        reviewComments: res.data.comments,
      });
    }
  },

  createPullRequest: async (params) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return false;

    set({ isLoading: true, error: null });
    const res = await window.conflux.git.createPullRequest({
      workspaceId,
      title: params.title,
      sourceBranch: params.sourceBranch,
      targetBranch: params.targetBranch ?? "main",
      isDraft: params.isDraft ?? false,
      authorType: "user",
      ...(params.description ? { description: params.description } : {}),
      ...(params.taskId ? { taskId: params.taskId } : {}),
    });

    if (res.ok) {
      set({ isLoading: false });
      await get().loadPullRequests();
      return true;
    } else {
      set({ isLoading: false, error: res.error.message });
      return false;
    }
  },

  updatePullRequest: async (prId, updates) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return false;

    const res = await window.conflux.git.updatePullRequest({
      workspaceId,
      prId,
      ...updates,
    });

    if (res.ok) {
      await get().loadPullRequests();
      if (get().selectedPullRequest?.prId === prId) {
        await get().selectPullRequest(prId);
      }
      return true;
    } else {
      set({ error: res.error.message });
      return false;
    }
  },

  mergePullRequest: async (prId) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return { success: false, message: "No active workspace" };

    set({ isLoading: true, error: null });
    const res = await window.conflux.git.mergePullRequest({
      workspaceId,
      prId,
      mergeMethod: "merge",
    });
    set({ isLoading: false });

    if (res.ok) {
      if (res.data.success) {
        await get().loadPullRequests();
        if (get().selectedPullRequest?.prId === prId) {
          await get().selectPullRequest(prId);
        }
        await get().refresh();
        return { success: true, message: res.data.message };
      } else {
        return { success: false, message: res.data.message };
      }
    } else {
      set({ error: res.error.message });
      return { success: false, message: res.error.message };
    }
  },

  loadReviewComments: async (prId, commitSha) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.listReviewComments({
      workspaceId,
      prId,
      commitSha,
    });
    if (res.ok) {
      set({ reviewComments: res.data.comments });
    }
  },

  addReviewComment: async (params) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return false;

    const res = await window.conflux.git.addReviewComment({
      workspaceId,
      filePath: params.filePath,
      content: params.content,
      authorType: "user",
      ...(params.prId !== undefined ? { prId: params.prId } : {}),
      ...(params.commitSha !== undefined ? { commitSha: params.commitSha } : {}),
      ...(params.lineNumber !== undefined ? { lineNumber: params.lineNumber } : {}),
    });

    if (res.ok) {
      await get().loadReviewComments(params.prId, params.commitSha);
      return true;
    } else {
      set({ error: res.error.message });
      return false;
    }
  },

  resolveReviewComment: async (commentId, resolved = true) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.resolveReviewComment({
      workspaceId,
      commentId,
      resolved,
    });
    if (res.ok) {
      set({
        reviewComments: get().reviewComments.map((c) =>
          c.commentId === commentId ? res.data.comment : c,
        ),
      });
    }
  },

  loadChecks: async (commitSha) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.listCheckRuns({ workspaceId, commitSha });
    if (res.ok) {
      set({
        checks: res.data.checks,
        allChecksPassed: res.data.allPassed,
      });
    }
  },

  recordCheckRun: async (params) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.recordCheckRun({
      workspaceId,
      ...params,
    });
    if (res.ok) {
      await get().loadChecks(params.commitSha);
    }
  },

  loadBranchProtections: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.getBranchProtections({ workspaceId });
    if (res.ok) {
      set({ protectionRules: res.data.rules });
    }
  },

  setBranchProtection: async (params) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.setBranchProtection({
      workspaceId,
      branchPattern: params.branchPattern,
      requirePullRequest: params.requirePullRequest ?? true,
      requireApprovals: params.requireApprovals ?? 1,
      requirePassingChecks: params.requirePassingChecks ?? true,
      blockForcePush: params.blockForcePush ?? true,
      enforceAdmins: false,
    });
    if (res.ok) {
      await get().loadBranchProtections();
    }
  },

  loadPushApprovals: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.getPushApprovals({ workspaceId });
    if (res.ok) {
      set({ pushApprovals: res.data.approvals });
    }
  },

  approvePush: async (pushApprovalId) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.approvePush({
      workspaceId,
      pushApprovalId,
      approverId: "user",
      notes: "Approved by workspace owner",
    });
    if (res.ok) {
      set({ activePushApprovalId: null, syncMessage: "Push approval granted. Push can proceed." });
      await get().loadPushApprovals();
    }
  },

  rejectPush: async (pushApprovalId) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.git.rejectPush({
      workspaceId,
      pushApprovalId,
      approverId: "user",
      notes: "Rejected by workspace owner",
    });
    if (res.ok) {
      set({ activePushApprovalId: null, error: "Push request rejected." });
      await get().loadPushApprovals();
    }
  },

  fetchRemoteConnections: async () => {
    const res = await window.conflux.gitRemote.listConnections();
    if (res.ok) {
      set({ remoteConnections: res.data.connections });
    }
  },

  connectRemote: async (params) => {
    set({ isLoading: true, error: null });
    const res = await window.conflux.gitRemote.connect({
      provider: params.provider,
      name: params.name,
      authType: params.authType,
      token: params.token,
      ...(params.username ? { username: params.username } : {}),
      ...(params.instanceUrl ? { instanceUrl: params.instanceUrl } : {}),
    });
    set({ isLoading: false });
    if (res.ok) {
      set({ syncMessage: `Connected ${params.name} (${params.provider}) successfully.` });
      await get().fetchRemoteConnections();
      return true;
    } else {
      set({ error: res.error.message });
      return false;
    }
  },

  disconnectRemote: async (connectionId) => {
    const res = await window.conflux.gitRemote.disconnect({ connectionId });
    if (res.ok) {
      set({
        remoteConnections: get().remoteConnections.filter((c) => c.id !== connectionId),
        syncMessage: "Remote connection disconnected.",
      });
      return true;
    }
    return false;
  },

  testRemoteConnection: async (connectionId) => {
    const res = await window.conflux.gitRemote.testConnection({ connectionId });
    if (res.ok) {
      return { ok: res.data.ok, ...(res.data.message ? { message: res.data.message } : {}) };
    }
    return { ok: false, message: res.error.message };
  },

  discoverRemoteRepos: async (options) => {
    set({ isDiscoveringRepos: true });
    const res = await window.conflux.gitRemote.discoverRepositories({
      ...(options?.connectionId ? { connectionId: options.connectionId } : {}),
      ...(options?.query ? { query: options.query } : {}),
      ...(options?.visibility ? { visibility: options.visibility } : {}),
    });
    set({ isDiscoveringRepos: false });
    if (res.ok) {
      set({ discoveredRepos: res.data.repositories });
    }
  },

  linkWorkspaceToRemote: async (params) => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return false;

    const res = await window.conflux.gitRemote.linkWorkspace({
      workspaceId,
      connectionId: params.connectionId,
      repoFullName: params.repoFullName,
      remoteUrl: params.remoteUrl,
      ...(params.defaultBranch ? { defaultBranch: params.defaultBranch } : {}),
    });
    if (res.ok) {
      set({
        remoteRepoLink: res.data.link,
        syncMessage: `Linked workspace to ${params.repoFullName}`,
      });
      return true;
    }
    return false;
  },

  fetchWorkspaceLink: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return;

    const res = await window.conflux.gitRemote.getWorkspaceLink({ workspaceId });
    if (res.ok) {
      set({ remoteRepoLink: res.data.link });
    }
  },

  syncRemoteMetadata: async () => {
    const workspaceId = get().workspaceId;
    if (!workspaceId) return false;

    set({ isSyncingRemote: true, error: null });
    const res = await window.conflux.gitRemote.syncMetadata({ workspaceId });
    set({ isSyncingRemote: false });
    if (res.ok) {
      set({
        remoteSyncResult: res.data.result,
        syncMessage: `Metadata synced: ${res.data.result.syncedPrs} PRs, ${res.data.result.syncedChecks} checks, ${res.data.result.syncedBranches} branches.`,
      });
      await get().loadPullRequests();
      await get().fetchWorkspaceLink();
      return true;
    } else {
      set({ error: res.error.message });
      return false;
    }
  },
}));
