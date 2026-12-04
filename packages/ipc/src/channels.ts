import { z } from "zod";

/**
 * The IPC channel registry is the single source of truth for every
 * request/response contract crossing the renderer <-> main boundary.
 *
 * Renderer code must never invoke `ipcRenderer` directly — it goes through
 * the typed preload bridge, which is generated from this registry.
 *
 * Main process handlers must never trust a payload until it has been
 * parsed by the matching `request` schema below.
 */

const deepLinkTakePendingRequest = z.void();
/** A validated `conflux://` link that arrived before the renderer was listening (cold start). */
const deepLinkTakePendingResponse = z.object({
  route: z.object({ route: z.string(), params: z.record(z.string()) }).nullable(),
});

const appGetVersionRequest = z.void();
const appGetVersionResponse = z.object({
  version: z.string().min(1),
});

const appPingRequest = z.object({
  message: z.string().min(1).max(500),
});
const appPingResponse = z.object({
  message: z.string(),
  receivedAt: z.number().int().nonnegative(),
});

export const workspaceSummarySchema = z.object({
  workspaceId: z.string().min(1),
  projectId: z.string().min(1),
  localPath: z.string().min(1),
  workspaceName: z.string().min(1),
  gitRoot: z.string().nullable(),
  lastOpenedAt: z.number().int().nonnegative(),
});

export const dirEntrySchema = z.object({
  name: z.string(),
  isDirectory: z.boolean(),
  isFile: z.boolean(),
  isSymlink: z.boolean(),
});

// A relative path arriving over IPC is bounded in length here; the actual
// workspace-boundary enforcement (no `..` escapes, no symlink escapes)
// happens in the main-process filesystem service, not in this schema.
const relativePathField = z.string().max(4096);

const workspaceOpenFolderRequest = z.union([z.void(), z.object({ path: z.string().optional() })]).optional();
const workspaceOpenFolderResponse = z.object({ workspace: workspaceSummarySchema.nullable() });

const workspaceGetActiveRequest = z.void();
const workspaceGetActiveResponse = z.object({ workspace: workspaceSummarySchema.nullable() });

const workspaceListDirectoryRequest = z.object({
  workspaceId: z.string().min(1),
  relativePath: relativePathField,
});
const workspaceListDirectoryResponse = z.object({ entries: z.array(dirEntrySchema) });

const workspaceReadFileRequest = z.object({
  workspaceId: z.string().min(1),
  relativePath: relativePathField,
});
// `mtimeMs` (from Node's fs.Stats) can have a fractional part on many
// filesystems — this must not be `.int()`.
const modifiedAtField = z.number().nonnegative();

const workspaceReadFileResponse = z.object({
  content: z.string(),
  modifiedAt: modifiedAtField,
});

// Matches the main-process filesystem service's MAX_TEXT_FILE_BYTES; kept
// as a character-count bound here (a coarse pre-check at the IPC layer —
// the byte-accurate limit is enforced server-side against the real UTF-8
// encoding).
const MAX_WRITE_CONTENT_CHARS = 5 * 1024 * 1024;

const workspaceWriteFileRequest = z.object({
  workspaceId: z.string().min(1),
  relativePath: relativePathField,
  content: z.string().max(MAX_WRITE_CONTENT_CHARS),
  expectedModifiedAt: modifiedAtField.nullable(),
});
const workspaceWriteFileResponse = z.object({ modifiedAt: modifiedAtField });

// The explorer's file actions. A path names a file or folder inside the open workspace (never
// the root); the Rust core enforces the boundary, `.git`, the name rules and links. Requests are
// strict: an unknown field is refused.
const explorerPathField = z.string().min(1).max(4096);

const workspaceCreateFileRequest = z.object({ workspaceId: z.string().min(1), relativePath: explorerPathField }).strict();
const workspaceCreateFileResponse = z.object({ relativePath: z.string().min(1), modifiedAt: modifiedAtField });

const workspaceCreateDirectoryRequest = z.object({ workspaceId: z.string().min(1), relativePath: explorerPathField }).strict();
const workspaceCreateDirectoryResponse = z.object({ relativePath: z.string().min(1) });

const workspaceRenamePathRequest = z
  .object({ workspaceId: z.string().min(1), relativePath: explorerPathField, newRelativePath: explorerPathField })
  .strict();
const workspaceRenamePathResponse = z.object({
  relativePath: z.string().min(1),
  newRelativePath: z.string().min(1),
  isDirectory: z.boolean(),
});

const workspaceDeletePathRequest = z.object({ workspaceId: z.string().min(1), relativePath: explorerPathField }).strict();
const workspaceDeletePathResponse = z.object({ relativePath: z.string().min(1), isDirectory: z.boolean() });

export const editorTabSchema = z.object({
  relativePath: relativePathField,
  pinned: z.boolean(),
});

export const editorCursorSchema = z.object({
  lineNumber: z.number().int().positive(),
  column: z.number().int().positive(),
});

export const editorSelectionSchema = z.object({
  startLineNumber: z.number().int().positive(),
  startColumn: z.number().int().positive(),
  endLineNumber: z.number().int().positive(),
  endColumn: z.number().int().positive(),
});

const MAX_RECENT_FILES = 20;

export const editorPersistedStateSchema = z.object({
  openTabs: z.array(editorTabSchema).max(200),
  activeRelativePath: relativePathField.nullable(),
  activeCursor: editorCursorSchema.nullable(),
  activeSelection: editorSelectionSchema.nullable(),
  // Most-recently-opened first, deduplicated, capped — distinct from
  // `openTabs` (still-open tabs can be closed and reordered independently).
  recentRelativePaths: z.array(relativePathField).max(MAX_RECENT_FILES).default([]),
});

const editorGetStateRequest = z.object({ workspaceId: z.string().min(1) });
const editorGetStateResponse = z.object({ state: editorPersistedStateSchema.nullable() });

const editorSaveStateRequest = z.object({
  workspaceId: z.string().min(1),
  state: editorPersistedStateSchema,
});
const editorSaveStateResponse = z.object({ saved: z.literal(true) });

export const terminalSessionSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  shellId: z.string().min(1),
  cwd: z.string().min(1),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  pid: z.number().int().positive(),
  state: z.enum(["running", "exited"]),
});

export const shellInfoSchema = z.object({
  id: z.enum(["pwsh", "powershell", "gitbash", "wsl", "cmd"]),
  displayName: z.string(),
});

const terminalListShellsRequest = z.object({ workspaceId: z.string().min(1) });
const terminalListShellsResponse = z.object({ shells: z.array(shellInfoSchema), defaultShellId: z.string() });

const terminalCreateRequest = z.object({
  workspaceId: z.string().min(1),
  shellId: z.string().min(1).optional(),
  cwd: relativePathField.optional(),
  cols: z.number().int().positive().max(2000),
  rows: z.number().int().positive().max(2000),
  // Only meaningful when shellId is "wsl" — selects a specific distribution
  // instead of whichever one `wsl.exe` defaults to (TASK-WSL-002).
  wslDistro: z.string().min(1).max(200).optional(),
});
const terminalCreateResponse = z.object({ session: terminalSessionSchema });

const terminalWriteRequest = z.object({
  sessionId: z.string().min(1),
  // Bounded so a single IPC call can't be used to hand the PTY an
  // arbitrarily large buffer; xterm.js sends small chunks per keystroke/paste anyway.
  data: z.string().max(1024 * 1024),
});
const terminalWriteResponse = z.object({ written: z.literal(true) });

const terminalResizeRequest = z.object({
  sessionId: z.string().min(1),
  cols: z.number().int().positive().max(2000),
  rows: z.number().int().positive().max(2000),
});
const terminalResizeResponse = z.object({ resized: z.literal(true) });

const terminalDisposeRequest = z.object({ sessionId: z.string().min(1) });
const terminalDisposeResponse = z.object({ disposed: z.literal(true) });

// Persisted terminal *tab shape* only (shell/title/order/active index) — a
// PTY process cannot survive the desktop app exiting, so restoring this
// state spawns fresh sessions of the same shape rather than reconnecting to
// the original processes (docs/desktop.md #28: reconnection is optional,
// surviving as a tab is not).
export const terminalPersistedTabSchema = z.object({
  shellId: z.string().min(1),
  title: z.string().min(1),
  wslDistro: z.string().min(1).max(200).optional(),
});

export const terminalPersistedStateSchema = z.object({
  tabs: z.array(terminalPersistedTabSchema).max(8),
  activeIndex: z.number().int().nonnegative().nullable(),
});

const terminalGetStateRequest = z.object({ workspaceId: z.string().min(1) });
const terminalGetStateResponse = z.object({ state: terminalPersistedStateSchema.nullable() });

const terminalSaveStateRequest = z.object({
  workspaceId: z.string().min(1),
  state: terminalPersistedStateSchema,
});
const terminalSaveStateResponse = z.object({ saved: z.literal(true) });

export const gitFileStatusSchema = z.object({
  path: z.string().min(1),
  status: z.enum(["modified", "added", "deleted", "untracked", "conflicted"]),
  staged: z.boolean(),
});

export const gitStatusResultSchema = z.object({
  isGitRepo: z.boolean(),
  currentBranch: z.string().nullable(),
  trackingBranch: z.string().nullable(),
  ahead: z.number().int().nonnegative(),
  behind: z.number().int().nonnegative(),
  files: z.array(gitFileStatusSchema),
});

export const gitBranchInfoSchema = z.object({
  name: z.string().min(1),
  current: z.boolean(),
  isRemote: z.boolean(),
});

const gitGetStatusRequest = z.object({ workspaceId: z.string().min(1) });
const gitGetStatusResponse = z.object({ status: gitStatusResultSchema });

const gitGetDiffRequest = z.object({
  workspaceId: z.string().min(1),
  relativePath: relativePathField.optional(),
  staged: z.boolean().optional(),
});
const gitGetDiffResponse = z.object({ diff: z.string() });

const gitListBranchesRequest = z.object({ workspaceId: z.string().min(1) });
const gitListBranchesResponse = z.object({ branches: z.array(gitBranchInfoSchema) });

const gitSwitchBranchRequest = z.object({
  workspaceId: z.string().min(1),
  branchName: z.string().min(1),
  createNew: z.boolean().optional(),
});
const gitSwitchBranchResponse = z.object({ currentBranch: z.string() });

const gitStageRequest = z.object({
  workspaceId: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1),
});
const gitStageResponse = z.object({ staged: z.literal(true) });

const gitUnstageRequest = z.object({
  workspaceId: z.string().min(1),
  paths: z.array(z.string().min(1)).min(1),
});
const gitUnstageResponse = z.object({ unstaged: z.literal(true) });

const gitInitRequest = z.object({ workspaceId: z.string().min(1) });
const gitInitResponse = z.object({ gitRoot: z.string().min(1) });

const gitCloneRequest = z.object({
  url: z.string().min(1).max(2048),
  /** Folder to clone into; omitted -> the main process asks with a native folder picker. */
  parentDir: z.string().min(1).optional(),
});
/** `workspace` is null when the user cancels the folder picker. */
const gitCloneResponse = z.object({ workspace: workspaceSummarySchema.nullable() });

export const gitPullRequestStatusSchema = z.enum(["open", "draft", "merged", "closed"]);
export type GitPullRequestStatus = z.infer<typeof gitPullRequestStatusSchema>;

export const gitCheckStatusSchema = z.enum(["pending", "success", "failure", "skipped"]);
export type GitCheckStatus = z.infer<typeof gitCheckStatusSchema>;

export const gitCheckRunSchema = z.object({
  checkId: z.string(),
  workspaceId: z.string(),
  commitSha: z.string(),
  prId: z.string().optional(),
  name: z.string(),
  status: gitCheckStatusSchema,
  conclusion: z.string().optional(),
  detailsUrl: z.string().optional(),
  durationMs: z.number().optional(),
  verificationEvidenceId: z.string().optional(),
  createdAt: z.number(),
  completedAt: z.number().optional(),
});
export type GitCheckRun = z.infer<typeof gitCheckRunSchema>;

export const gitPullRequestSchema = z.object({
  prId: z.string(),
  projectId: z.string(),
  workspaceId: z.string(),
  number: z.number(),
  title: z.string(),
  description: z.string(),
  sourceBranch: z.string(),
  targetBranch: z.string(),
  status: gitPullRequestStatusSchema,
  isDraft: z.boolean(),
  authorType: z.enum(["user", "agent", "system"]),
  authorId: z.string(),
  taskId: z.string().optional(),
  runId: z.string().optional(),
  mergeCommitSha: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  closedAt: z.number().optional(),
  mergedAt: z.number().optional(),
});
export type GitPullRequest = z.infer<typeof gitPullRequestSchema>;

export const gitReviewCommentSchema = z.object({
  commentId: z.string(),
  workspaceId: z.string(),
  prId: z.string().optional(),
  commitSha: z.string().optional(),
  filePath: z.string(),
  lineNumber: z.number().optional(),
  authorType: z.enum(["user", "agent", "system"]),
  authorId: z.string(),
  content: z.string(),
  status: z.enum(["pending", "resolved"]),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type GitReviewComment = z.infer<typeof gitReviewCommentSchema>;

export const gitBranchProtectionRuleSchema = z.object({
  ruleId: z.string(),
  workspaceId: z.string(),
  branchPattern: z.string(),
  requirePullRequest: z.boolean(),
  requireApprovals: z.number(),
  requirePassingChecks: z.boolean(),
  blockForcePush: z.boolean(),
  enforceAdmins: z.boolean().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type GitBranchProtectionRule = z.infer<typeof gitBranchProtectionRuleSchema>;

export const gitPushApprovalSchema = z.object({
  pushApprovalId: z.string(),
  workspaceId: z.string(),
  branch: z.string(),
  remote: z.string(),
  commitSha: z.string(),
  requesterId: z.string(),
  requesterType: z.string(),
  status: z.enum(["pending", "approved", "rejected"]),
  approverId: z.string().optional(),
  notes: z.string().optional(),
  requestedAt: z.number(),
  decidedAt: z.number().optional(),
});
export type GitPushApproval = z.infer<typeof gitPushApprovalSchema>;

export const gitCommitProvenanceSchema = z.object({
  commitSha: z.string(),
  message: z.string(),
  summary: z.string(),
  author: z.string(),
  timestamp: z.number(),
  taskId: z.string().optional(),
  agentId: z.string().optional(),
  runId: z.string().optional(),
  intentId: z.string().optional(),
  verificationId: z.string().optional(),
  provenanceId: z.string().optional(),
  trailers: z.record(z.string()).optional(),
  checks: z.array(gitCheckRunSchema).optional(),
});
export type GitCommitProvenance = z.infer<typeof gitCommitProvenanceSchema>;

const gitCommitRequest = z.object({
  workspaceId: z.string().min(1),
  message: z.string().min(1).max(10000),
  taskId: z.string().optional(),
  agentId: z.string().optional(),
  runId: z.string().optional(),
  intentId: z.string().optional(),
  verificationId: z.string().optional(),
  actorType: z.enum(["user", "agent", "system"]).optional(),
});
const gitCommitResponse = z.object({
  commitHash: z.string(),
  summary: z.string(),
});

const gitGetCommitProvenanceRequest = z.object({
  workspaceId: z.string().min(1),
  commitSha: z.string().min(1),
});
const gitGetCommitProvenanceResponse = z.object({
  provenance: gitCommitProvenanceSchema.nullable(),
});

const gitRequestPushApprovalRequest = z.object({
  workspaceId: z.string().min(1),
  branch: z.string().min(1),
  remote: z.string().min(1).default("origin"),
  notes: z.string().optional(),
  requesterType: z.enum(["user", "agent", "system"]).default("user"),
  requesterId: z.string().optional(),
});
const gitRequestPushApprovalResponse = z.object({
  approval: gitPushApprovalSchema,
});

const gitApprovePushRequest = z.object({
  workspaceId: z.string().min(1),
  pushApprovalId: z.string().min(1),
  approverId: z.string().min(1),
  notes: z.string().optional(),
});
const gitApprovePushResponse = z.object({
  approval: gitPushApprovalSchema,
});

const gitRejectPushRequest = z.object({
  workspaceId: z.string().min(1),
  pushApprovalId: z.string().min(1),
  approverId: z.string().min(1),
  notes: z.string().optional(),
});
const gitRejectPushResponse = z.object({
  approval: gitPushApprovalSchema,
});

const gitGetPushApprovalsRequest = z.object({
  workspaceId: z.string().min(1),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
  branch: z.string().optional(),
});
const gitGetPushApprovalsResponse = z.object({
  approvals: z.array(gitPushApprovalSchema),
});

const gitCreatePullRequestRequest = z.object({
  workspaceId: z.string().min(1),
  title: z.string().min(1).max(300),
  description: z.string().optional(),
  sourceBranch: z.string().min(1),
  targetBranch: z.string().min(1).default("main"),
  isDraft: z.boolean().optional(),
  taskId: z.string().optional(),
  runId: z.string().optional(),
  authorType: z.enum(["user", "agent", "system"]).default("user"),
  authorId: z.string().optional(),
});
const gitCreatePullRequestResponse = z.object({
  pullRequest: gitPullRequestSchema,
});

const gitGetPullRequestsRequest = z.object({
  workspaceId: z.string().min(1),
  status: gitPullRequestStatusSchema.optional(),
  branch: z.string().optional(),
});
const gitGetPullRequestsResponse = z.object({
  pullRequests: z.array(gitPullRequestSchema),
});

const gitGetPullRequestDetailsRequest = z.object({
  workspaceId: z.string().min(1),
  prId: z.string().min(1),
});
const gitGetPullRequestDetailsResponse = z.object({
  pullRequest: gitPullRequestSchema,
  checks: z.array(gitCheckRunSchema),
  comments: z.array(gitReviewCommentSchema),
  protectionEvaluation: z.object({
    allowed: z.boolean(),
    reasons: z.array(z.string()),
  }),
});

const gitUpdatePullRequestRequest = z.object({
  workspaceId: z.string().min(1),
  prId: z.string().min(1),
  title: z.string().min(1).max(300).optional(),
  description: z.string().optional(),
  status: gitPullRequestStatusSchema.optional(),
  isDraft: z.boolean().optional(),
});
const gitUpdatePullRequestResponse = z.object({
  pullRequest: gitPullRequestSchema,
});

const gitMergePullRequestRequest = z.object({
  workspaceId: z.string().min(1),
  prId: z.string().min(1),
  mergeMethod: z.enum(["merge", "squash", "rebase"]).default("merge"),
  authorId: z.string().optional(),
});
const gitMergePullRequestResponse = z.object({
  success: z.boolean(),
  mergeCommitSha: z.string().optional(),
  message: z.string(),
});

const gitAddReviewCommentRequest = z.object({
  workspaceId: z.string().min(1),
  prId: z.string().optional(),
  commitSha: z.string().optional(),
  filePath: z.string().min(1),
  lineNumber: z.number().int().positive().optional(),
  content: z.string().min(1).max(10000),
  authorType: z.enum(["user", "agent", "system"]).default("user"),
  authorId: z.string().optional(),
});
const gitAddReviewCommentResponse = z.object({
  comment: gitReviewCommentSchema,
});

const gitListReviewCommentsRequest = z.object({
  workspaceId: z.string().min(1),
  prId: z.string().optional(),
  commitSha: z.string().optional(),
  filePath: z.string().optional(),
});
const gitListReviewCommentsResponse = z.object({
  comments: z.array(gitReviewCommentSchema),
});

const gitResolveReviewCommentRequest = z.object({
  workspaceId: z.string().min(1),
  commentId: z.string().min(1),
  resolved: z.boolean().default(true),
});
const gitResolveReviewCommentResponse = z.object({
  comment: gitReviewCommentSchema,
});

const gitRecordCheckRunRequest = z.object({
  workspaceId: z.string().min(1),
  commitSha: z.string().min(1),
  prId: z.string().optional(),
  name: z.string().min(1),
  status: gitCheckStatusSchema,
  conclusion: z.string().optional(),
  detailsUrl: z.string().optional(),
  durationMs: z.number().optional(),
  verificationEvidenceId: z.string().optional(),
});
const gitRecordCheckRunResponse = z.object({
  check: gitCheckRunSchema,
});

const gitListCheckRunsRequest = z.object({
  workspaceId: z.string().min(1),
  commitSha: z.string().min(1),
});
const gitListCheckRunsResponse = z.object({
  checks: z.array(gitCheckRunSchema),
  allPassed: z.boolean(),
});

const gitSetBranchProtectionRequest = z.object({
  workspaceId: z.string().min(1),
  branchPattern: z.string().min(1),
  requirePullRequest: z.boolean().default(true),
  requireApprovals: z.number().int().min(0).default(1),
  requirePassingChecks: z.boolean().default(true),
  blockForcePush: z.boolean().default(true),
  enforceAdmins: z.boolean().default(false),
});
const gitSetBranchProtectionResponse = z.object({
  rule: gitBranchProtectionRuleSchema,
});

const gitGetBranchProtectionsRequest = z.object({
  workspaceId: z.string().min(1),
});
const gitGetBranchProtectionsResponse = z.object({
  rules: z.array(gitBranchProtectionRuleSchema),
});

const gitEvaluateBranchProtectionRequest = z.object({
  workspaceId: z.string().min(1),
  branch: z.string().min(1),
  action: z.enum(["push", "merge"]),
  isForce: z.boolean().optional(),
  prId: z.string().optional(),
  actorType: z.enum(["user", "agent", "system"]).default("user"),
});
const gitEvaluateBranchProtectionResponse = z.object({
  allowed: z.boolean(),
  reasons: z.array(z.string()),
  matchedRule: gitBranchProtectionRuleSchema.nullable(),
});

const gitFetchRequest = z.object({
  workspaceId: z.string().min(1),
  remote: z.string().min(1).max(200).optional(),
});
const gitFetchResponse = z.object({ fetched: z.literal(true) });

const gitPullRequest = z.object({ workspaceId: z.string().min(1) });
const gitPullResponse = z.object({ summary: z.string() });

// setUpstream must be explicit and true, coming from a user-confirmed
// "Publish branch" action — never silently inferred (docs/security.md #24:
// push is an R3 external mutation).
const gitPushRequest = z.object({
  workspaceId: z.string().min(1),
  setUpstream: z.boolean().optional(),
  force: z.boolean().optional(),
  bypassProtection: z.boolean().optional(),
  actorType: z.enum(["user", "agent", "system"]).optional(),
  actorId: z.string().optional(),
});
const gitPushResponse = z.object({
  summary: z.string(),
  status: z.enum(["pushed", "approval_required", "blocked"]).default("pushed"),
  approvalId: z.string().optional(),
  reason: z.string().optional(),
});

// Remote Git Integration schemas (Section 50, TASK-INTEGRATION-GIT-001..006)
export const gitRemoteProviderTypeSchema = z.enum(["github", "gitlab", "bitbucket"]);
export const gitRemoteAuthTypeSchema = z.enum(["pat", "oauth", "app"]);
export const gitRemoteConnectionStatusSchema = z.enum(["connected", "expired", "error"]);

export const gitRemoteConnectionSchema = z.object({
  id: z.string().min(1),
  provider: gitRemoteProviderTypeSchema,
  name: z.string().min(1),
  authType: gitRemoteAuthTypeSchema,
  status: gitRemoteConnectionStatusSchema,
  username: z.string().min(1),
  displayName: z.string().optional(),
  avatarUrl: z.string().optional(),
  instanceUrl: z.string().optional(),
  scopes: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const gitRemoteRepositorySchema = z.object({
  id: z.string().min(1),
  provider: gitRemoteProviderTypeSchema,
  connectionId: z.string().min(1),
  fullName: z.string().min(1),
  name: z.string().min(1),
  owner: z.string().min(1),
  description: z.string().nullable().optional(),
  isPrivate: z.boolean(),
  defaultBranch: z.string().default("main"),
  cloneUrlHttp: z.string(),
  cloneUrlSsh: z.string().optional(),
  webUrl: z.string(),
  starsCount: z.number().int().nonnegative().default(0),
  forksCount: z.number().int().nonnegative().default(0),
  openIssuesCount: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
});

export const gitRemoteRepoLinkSchema = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().min(1),
  repoFullName: z.string().min(1),
  remoteUrl: z.string().min(1),
  defaultBranch: z.string().default("main"),
  lastSyncedAt: z.number().int().nonnegative().nullable().optional(),
});

export const gitRemoteSyncResultSchema = z.object({
  connectionId: z.string().min(1),
  repoFullName: z.string().min(1),
  syncedPrs: z.number().int().nonnegative(),
  syncedChecks: z.number().int().nonnegative(),
  syncedBranches: z.number().int().nonnegative(),
  timestamp: z.number().int().nonnegative(),
});

const gitRemoteListConnectionsRequest = z.object({});
const gitRemoteListConnectionsResponse = z.object({
  connections: z.array(gitRemoteConnectionSchema),
});

const gitRemoteConnectRequest = z.object({
  provider: gitRemoteProviderTypeSchema,
  name: z.string().min(1).max(100),
  authType: gitRemoteAuthTypeSchema.default("pat"),
  token: z.string().min(1),
  username: z.string().optional(),
  instanceUrl: z.string().optional(),
});
const gitRemoteConnectResponse = z.object({
  connection: gitRemoteConnectionSchema,
});

const gitRemoteDisconnectRequest = z.object({
  connectionId: z.string().min(1),
});
const gitRemoteDisconnectResponse = z.object({
  success: z.boolean(),
});

const gitRemoteTestConnectionRequest = z.object({
  connectionId: z.string().min(1),
});
const gitRemoteTestConnectionResponse = z.object({
  ok: z.boolean(),
  message: z.string().optional(),
});

const gitRemoteDiscoverRepositoriesRequest = z.object({
  connectionId: z.string().optional(),
  query: z.string().optional(),
  visibility: z.enum(["all", "public", "private"]).default("all").optional(),
  page: z.number().int().positive().default(1).optional(),
  perPage: z.number().int().positive().max(100).default(30).optional(),
});
const gitRemoteDiscoverRepositoriesResponse = z.object({
  repositories: z.array(gitRemoteRepositorySchema),
  totalCount: z.number().int().nonnegative(),
});

const gitRemoteGetRepositoryRequest = z.object({
  connectionId: z.string().min(1),
  repoFullName: z.string().min(1),
});
const gitRemoteGetRepositoryResponse = z.object({
  repository: gitRemoteRepositorySchema,
});

const gitRemoteSyncMetadataRequest = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().optional(),
  repoFullName: z.string().optional(),
});
const gitRemoteSyncMetadataResponse = z.object({
  result: gitRemoteSyncResultSchema,
});

const gitRemoteLinkWorkspaceRequest = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().min(1),
  repoFullName: z.string().min(1),
  remoteUrl: z.string().min(1),
  defaultBranch: z.string().optional(),
});
const gitRemoteLinkWorkspaceResponse = z.object({
  success: z.boolean(),
  link: gitRemoteRepoLinkSchema,
});

const gitRemoteGetWorkspaceLinkRequest = z.object({
  workspaceId: z.string().min(1),
});
const gitRemoteGetWorkspaceLinkResponse = z.object({
  link: gitRemoteRepoLinkSchema.nullable(),
});

// Issue Tracking schemas (Section 51, TASK-INTEGRATION-ISSUE-001..005)
export const issueProviderTypeSchema = z.enum(["jira", "linear", "github"]);
export const issueAuthTypeSchema = z.enum(["api_token", "pat", "oauth"]);
export const issueStatusSchema = z.enum(["backlog", "todo", "in_progress", "in_review", "done", "cancelled"]);
export const issuePrioritySchema = z.enum(["lowest", "low", "medium", "high", "highest"]);
export const issueSyncDirectionSchema = z.enum(["inbound", "outbound", "bidirectional"]);
export const issueSyncStatusSchema = z.enum(["synced", "pending", "conflict", "error"]);

export const issueConnectionSchema = z.object({
  id: z.string().min(1),
  provider: issueProviderTypeSchema,
  name: z.string().min(1),
  authType: issueAuthTypeSchema,
  status: z.enum(["connected", "expired", "error"]),
  baseUrl: z.string().min(1),
  emailOrUsername: z.string().optional(),
  scopes: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const externalProjectSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullable().optional(),
  provider: issueProviderTypeSchema,
  iconUrl: z.string().optional(),
});

export const externalIssueSchema = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  title: z.string().min(1),
  description: z.string().nullable().optional(),
  status: issueStatusSchema,
  statusRaw: z.string(),
  priority: issuePrioritySchema,
  assignee: z.string().nullable().optional(),
  url: z.string().min(1),
  projectKey: z.string().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const confluxTaskSchema = z.object({
  taskId: z.string().min(1),
  projectId: z.string().min(1),
  workspaceId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().default(""),
  status: issueStatusSchema.default("todo"),
  priority: issuePrioritySchema.default("medium"),
  assignee: z.string().nullable().optional(),
  labels: z.array(z.string()).default([]),
  externalLink: z.object({
    linkId: z.string(),
    connectionId: z.string(),
    provider: issueProviderTypeSchema,
    externalIssueId: z.string(),
    externalIssueKey: z.string(),
    externalIssueUrl: z.string(),
    syncDirection: issueSyncDirectionSchema,
    lastSyncedAt: z.number().nullable().optional(),
    syncStatus: issueSyncStatusSchema,
  }).nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const externalIssueLinkSchema = z.object({
  linkId: z.string().min(1),
  taskId: z.string().min(1),
  connectionId: z.string().min(1),
  externalIssueId: z.string().min(1),
  externalIssueKey: z.string().min(1),
  externalIssueUrl: z.string().min(1),
  syncDirection: issueSyncDirectionSchema.default("bidirectional"),
  lastSyncedAt: z.number().int().nonnegative().nullable().optional(),
  syncStatus: issueSyncStatusSchema.default("synced"),
});

export const issueSyncResultSchema = z.object({
  syncedInbound: z.number().int().nonnegative(),
  syncedOutbound: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  timestamp: z.number().int().nonnegative(),
});

// Request & Response schemas
const issueListConnectionsRequest = z.object({});
const issueListConnectionsResponse = z.object({
  connections: z.array(issueConnectionSchema),
});

const issueConnectRequest = z.object({
  provider: issueProviderTypeSchema,
  name: z.string().min(1).max(100),
  authType: issueAuthTypeSchema.default("api_token"),
  baseUrl: z.string().min(1),
  token: z.string().min(1),
  emailOrUsername: z.string().optional(),
});
const issueConnectResponse = z.object({
  connection: issueConnectionSchema,
});

const issueDisconnectRequest = z.object({
  connectionId: z.string().min(1),
});
const issueDisconnectResponse = z.object({
  success: z.boolean(),
});

const issueTestConnectionRequest = z.object({
  connectionId: z.string().min(1),
});
const issueTestConnectionResponse = z.object({
  ok: z.boolean(),
  message: z.string().optional(),
});

const issueListProjectsRequest = z.object({
  connectionId: z.string().min(1),
});
const issueListProjectsResponse = z.object({
  projects: z.array(externalProjectSchema),
});

const issueSearchIssuesRequest = z.object({
  connectionId: z.string().min(1),
  query: z.string().optional(),
  projectKey: z.string().optional(),
  status: z.string().optional(),
  limit: z.number().int().positive().max(100).default(50).optional(),
});
const issueSearchIssuesResponse = z.object({
  issues: z.array(externalIssueSchema),
  totalCount: z.number().int().nonnegative(),
});

const issueImportTaskRequest = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().min(1),
  externalIssueId: z.string().min(1),
  syncDirection: issueSyncDirectionSchema.default("bidirectional").optional(),
});
const issueImportTaskResponse = z.object({
  task: confluxTaskSchema,
  link: externalIssueLinkSchema,
});

const issueListTasksRequest = z.object({
  workspaceId: z.string().min(1),
  status: issueStatusSchema.optional(),
});
const issueListTasksResponse = z.object({
  tasks: z.array(confluxTaskSchema),
});

const issueUpdateTaskRequest = z.object({
  workspaceId: z.string().min(1),
  taskId: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  status: issueStatusSchema.optional(),
  priority: issuePrioritySchema.optional(),
  assignee: z.string().nullable().optional(),
  labels: z.array(z.string()).optional(),
  syncToExternal: z.boolean().default(true).optional(),
});
const issueUpdateTaskResponse = z.object({
  task: confluxTaskSchema,
});

const issueSyncStatusRequest = z.object({
  workspaceId: z.string().min(1),
  taskId: z.string().optional(),
});
const issueSyncStatusResponse = z.object({
  result: issueSyncResultSchema,
});

// CI Integrations schemas (Section 52, TASK-CI-001..005)
export const ciProviderTypeSchema = z.enum(["github_actions", "gitlab_ci", "generic"]);
export const ciStatusSchema = z.enum(["queued", "in_progress", "success", "failure", "cancelled", "timed_out"]);

export const ciJobSchema = z.object({
  jobId: z.string().min(1),
  name: z.string().min(1),
  status: ciStatusSchema,
  conclusion: z.string().nullable().optional(),
  startedAt: z.number().int().nonnegative().nullable().optional(),
  completedAt: z.number().int().nonnegative().nullable().optional(),
  htmlUrl: z.string().optional(),
});

export const ciPipelineRunSchema = z.object({
  runId: z.string().min(1),
  provider: ciProviderTypeSchema,
  pipelineName: z.string().min(1),
  commitSha: z.string().min(1),
  branch: z.string().min(1),
  status: ciStatusSchema,
  conclusion: z.string().nullable().optional(),
  htmlUrl: z.string().optional(),
  triggerActor: z.string().nullable().optional(),
  startedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable().optional(),
  jobs: z.array(ciJobSchema).default([]),
});

export const ciLogChunkSchema = z.object({
  jobId: z.string().min(1),
  content: z.string(),
  isTruncated: z.boolean().default(false),
});

const ciListRunsRequest = z.object({
  workspaceId: z.string().min(1),
  commitSha: z.string().optional(),
  branch: z.string().optional(),
  limit: z.number().int().positive().max(100).default(20).optional(),
});
const ciListRunsResponse = z.object({
  runs: z.array(ciPipelineRunSchema),
});

const ciGetRunRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
});
const ciGetRunResponse = z.object({
  run: ciPipelineRunSchema,
});

const ciTriggerRequest = z.object({
  workspaceId: z.string().min(1),
  provider: ciProviderTypeSchema.default("github_actions"),
  workflowOrPipelineId: z.string().min(1),
  branch: z.string().min(1),
  inputs: z.record(z.string()).optional(),
});
const ciTriggerResponse = z.object({
  run: ciPipelineRunSchema,
});

const ciCancelRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
});
const ciCancelResponse = z.object({
  success: z.boolean(),
});

const ciGetJobLogsRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
  jobId: z.string().min(1),
});
const ciGetJobLogsResponse = z.object({
  jobId: z.string(),
  content: z.string(),
  isTruncated: z.boolean(),
});

const ciMapToVerificationRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
});
const ciMapToVerificationResponse = z.object({
  success: z.boolean(),
  verificationJobId: z.string(),
  status: z.enum(["passed", "failed"]),
  diagnosticCount: z.number().int().nonnegative(),
});

// Observability Integrations schemas (Section 53, TASK-OBS-001..005)
export const observabilityProviderTypeSchema = z.enum(["sentry", "datadog", "grafana", "pagerduty"]);
export const incidentSeveritySchema = z.enum(["critical", "high", "medium", "low", "info"]);
export const incidentStatusSchema = z.enum(["triggered", "acknowledged", "resolved"]);

export const observabilityConnectionSchema = z.object({
  connectionId: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: observabilityProviderTypeSchema,
  name: z.string().min(1),
  instanceUrl: z.string().optional(),
  organization: z.string().optional(),
  project: z.string().optional(),
  status: z.enum(["connected", "error"]),
  createdAt: z.number().int().nonnegative(),
  lastSyncedAt: z.number().int().nonnegative().optional(),
});

export const observabilityIncidentSchema = z.object({
  incidentId: z.string().min(1),
  connectionId: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: observabilityProviderTypeSchema,
  externalId: z.string().min(1),
  title: z.string().min(1),
  summary: z.string(),
  severity: incidentSeveritySchema,
  status: incidentStatusSchema,
  serviceName: z.string().optional(),
  environment: z.string().optional(),
  stackTrace: z.string().optional(),
  eventCount: z.number().int().nonnegative().optional(),
  firstSeenAt: z.number().int().nonnegative().optional(),
  lastSeenAt: z.number().int().nonnegative(),
  externalUrl: z.string().optional(),
  tags: z.record(z.string()).optional(),
  importedTaskId: z.string().optional(),
});

const observabilityListConnectionsRequest = z.object({
  workspaceId: z.string().min(1),
});
const observabilityListConnectionsResponse = z.object({
  connections: z.array(observabilityConnectionSchema),
});

const observabilityConnectAccountRequest = z.object({
  workspaceId: z.string().min(1),
  provider: observabilityProviderTypeSchema,
  name: z.string().min(1),
  token: z.string().min(1),
  instanceUrl: z.string().optional(),
  organization: z.string().optional(),
  project: z.string().optional(),
});
const observabilityConnectAccountResponse = z.object({
  connection: observabilityConnectionSchema,
});

const observabilityDisconnectAccountRequest = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().min(1),
});
const observabilityDisconnectAccountResponse = z.object({
  success: z.boolean(),
});

const observabilityTestConnectionRequest = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().min(1),
});
const observabilityTestConnectionResponse = z.object({
  ok: z.boolean(),
  message: z.string().optional(),
});

const observabilityListIncidentsRequest = z.object({
  workspaceId: z.string().min(1),
  provider: observabilityProviderTypeSchema.optional(),
  status: incidentStatusSchema.optional(),
  query: z.string().optional(),
});
const observabilityListIncidentsResponse = z.object({
  incidents: z.array(observabilityIncidentSchema),
});

const observabilityGetIncidentRequest = z.object({
  workspaceId: z.string().min(1),
  incidentId: z.string().min(1),
});
const observabilityGetIncidentResponse = z.object({
  incident: observabilityIncidentSchema,
});

const observabilityUpdateIncidentStatusRequest = z.object({
  workspaceId: z.string().min(1),
  incidentId: z.string().min(1),
  status: incidentStatusSchema,
});
const observabilityUpdateIncidentStatusResponse = z.object({
  success: z.boolean(),
  incident: observabilityIncidentSchema,
});

const observabilityImportIncidentToTaskRequest = z.object({
  workspaceId: z.string().min(1),
  incidentId: z.string().min(1),
  taskTitle: z.string().optional(),
});
const observabilityImportIncidentToTaskResponse = z.object({
  success: z.boolean(),
  taskId: z.string(),
  taskTitle: z.string(),
  proposalCreated: z.boolean(),
});

// Communication Integrations schemas (Section 54, TASK-COMMS-001..005)
export const communicationProviderTypeSchema = z.enum(["slack", "teams", "webhook"]);
export const communicationEventTypeSchema = z.enum([
  "approval_required",
  "verification_failed",
  "verification_passed",
  "agent_completed",
  "agent_failed",
]);
export const communicationChannelStatusSchema = z.enum(["active", "failing", "disabled"]);

export const communicationChannelSchema = z.object({
  channelId: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: communicationProviderTypeSchema,
  name: z.string().min(1),
  destinationUrl: z.string().min(1),
  enabledEvents: z.array(communicationEventTypeSchema),
  status: communicationChannelStatusSchema,
  lastNotifiedAt: z.number().int().nonnegative().optional(),
  lastError: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const communicationDispatchStatusSchema = z.enum(["delivered", "failed"]);

export const communicationDispatchLogSchema = z.object({
  dispatchId: z.string().min(1),
  channelId: z.string().min(1),
  workspaceId: z.string().min(1),
  eventType: communicationEventTypeSchema,
  title: z.string().min(1),
  payloadJson: z.string(),
  status: communicationDispatchStatusSchema,
  httpStatusCode: z.number().int().optional(),
  error: z.string().optional(),
  dispatchedAt: z.number().int().nonnegative(),
});

const communicationListChannelsRequest = z.object({
  workspaceId: z.string().min(1),
});
const communicationListChannelsResponse = z.object({
  channels: z.array(communicationChannelSchema),
});

const communicationCreateChannelRequest = z.object({
  workspaceId: z.string().min(1),
  provider: communicationProviderTypeSchema,
  name: z.string().min(1),
  destinationUrl: z.string().min(1),
  enabledEvents: z.array(communicationEventTypeSchema),
});
const communicationCreateChannelResponse = z.object({
  channel: communicationChannelSchema,
});

const communicationUpdateChannelRequest = z.object({
  workspaceId: z.string().min(1),
  channelId: z.string().min(1),
  name: z.string().min(1).optional(),
  destinationUrl: z.string().min(1).optional(),
  enabledEvents: z.array(communicationEventTypeSchema).optional(),
  status: communicationChannelStatusSchema.optional(),
});
const communicationUpdateChannelResponse = z.object({
  channel: communicationChannelSchema,
});

const communicationDeleteChannelRequest = z.object({
  workspaceId: z.string().min(1),
  channelId: z.string().min(1),
});
const communicationDeleteChannelResponse = z.object({
  success: z.boolean(),
});

const communicationTestChannelRequest = z.object({
  workspaceId: z.string().min(1),
  channelId: z.string().min(1),
});
const communicationTestChannelResponse = z.object({
  ok: z.boolean(),
  message: z.string().optional(),
});

const communicationDispatchNotificationRequest = z.object({
  workspaceId: z.string().min(1),
  eventType: communicationEventTypeSchema,
  title: z.string().min(1),
  description: z.string().min(1),
  severity: z.enum(["critical", "high", "medium", "low"]).optional(),
  fields: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
  actionUrl: z.string().optional(),
});
const communicationDispatchNotificationResponse = z.object({
  deliveredCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  dispatches: z.array(communicationDispatchLogSchema),
});

const communicationListDispatchesRequest = z.object({
  workspaceId: z.string().min(1),
  channelId: z.string().optional(),
  limit: z.number().int().positive().optional(),
});
const communicationListDispatchesResponse = z.object({
  dispatches: z.array(communicationDispatchLogSchema),
});

// Deployment Integrations schemas (Section 55, TASK-DEPLOY-001..009)
export const deploymentProviderTypeSchema = z.enum(["vercel", "netlify", "aws", "gcp", "azure"]);
export const deploymentEnvironmentSchema = z.enum(["preview", "staging", "production"]);
export const deploymentStatusSchema = z.enum(["queued", "building", "ready", "error", "cancelled"]);
export const deploymentApprovalStatusSchema = z.enum(["pending", "approved", "rejected", "not_required"]);

export const deploymentConnectionSchema = z.object({
  connectionId: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: deploymentProviderTypeSchema,
  name: z.string().min(1),
  projectIdOrSiteId: z.string().min(1),
  status: z.enum(["connected", "error"]),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const deploymentRecordSchema = z.object({
  deploymentId: z.string().min(1),
  connectionId: z.string().min(1),
  workspaceId: z.string().min(1),
  provider: deploymentProviderTypeSchema,
  name: z.string().min(1),
  environment: deploymentEnvironmentSchema,
  status: deploymentStatusSchema,
  commitSha: z.string().optional(),
  branch: z.string().optional(),
  previewUrl: z.string().optional(),
  productionUrl: z.string().optional(),
  approvalStatus: deploymentApprovalStatusSchema,
  approvedBy: z.string().optional(),
  approvedAt: z.number().int().nonnegative().optional(),
  externalId: z.string().optional(),
  rollbackOfDeploymentId: z.string().optional(),
  errorMessage: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const deploymentAuditLogSchema = z.object({
  auditId: z.string().min(1),
  deploymentId: z.string().min(1),
  workspaceId: z.string().min(1),
  actor: z.string().min(1),
  action: z.enum(["requested", "approved", "rejected", "deployed", "rollback"]),
  detailsJson: z.string(),
  timestamp: z.number().int().nonnegative(),
});

const deploymentListConnectionsRequest = z.object({
  workspaceId: z.string().min(1),
});
const deploymentListConnectionsResponse = z.object({
  connections: z.array(deploymentConnectionSchema),
});

const deploymentConnectAccountRequest = z.object({
  workspaceId: z.string().min(1),
  provider: deploymentProviderTypeSchema,
  name: z.string().min(1),
  token: z.string().min(1),
  projectIdOrSiteId: z.string().min(1),
});
const deploymentConnectAccountResponse = z.object({
  connection: deploymentConnectionSchema,
});

const deploymentDisconnectAccountRequest = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().min(1),
});
const deploymentDisconnectAccountResponse = z.object({
  success: z.boolean(),
});

const deploymentTestConnectionRequest = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().min(1),
});
const deploymentTestConnectionResponse = z.object({
  ok: z.boolean(),
  message: z.string().optional(),
});

const deploymentListDeploymentsRequest = z.object({
  workspaceId: z.string().min(1),
  environment: deploymentEnvironmentSchema.optional(),
  limit: z.number().int().positive().optional(),
});
const deploymentListDeploymentsResponse = z.object({
  deployments: z.array(deploymentRecordSchema),
});

const deploymentGetDeploymentRequest = z.object({
  workspaceId: z.string().min(1),
  deploymentId: z.string().min(1),
});
const deploymentGetDeploymentResponse = z.object({
  deployment: deploymentRecordSchema,
});

const deploymentCreateDeploymentRequest = z.object({
  workspaceId: z.string().min(1),
  connectionId: z.string().min(1),
  environment: deploymentEnvironmentSchema,
  branch: z.string().min(1),
  commitSha: z.string().optional(),
});
const deploymentCreateDeploymentResponse = z.object({
  deployment: deploymentRecordSchema,
  requiresApproval: z.boolean(),
});

const deploymentApproveProductionDeploymentRequest = z.object({
  workspaceId: z.string().min(1),
  deploymentId: z.string().min(1),
  decision: z.enum(["approved", "rejected"]),
  approver: z.string().min(1),
  notes: z.string().optional(),
});
const deploymentApproveProductionDeploymentResponse = z.object({
  deployment: deploymentRecordSchema,
  success: z.boolean(),
});

const deploymentRollbackRequest = z.object({
  workspaceId: z.string().min(1),
  deploymentId: z.string().min(1),
});
const deploymentRollbackResponse = z.object({
  deployment: deploymentRecordSchema,
  success: z.boolean(),
});

const deploymentListAuditLogsRequest = z.object({
  workspaceId: z.string().min(1),
  deploymentId: z.string().optional(),
  limit: z.number().int().positive().optional(),
});
const deploymentListAuditLogsResponse = z.object({
  audits: z.array(deploymentAuditLogSchema),
});

// Agent schemas
export const agentRoleSchema = z.enum(["general", "qa", "backend", "frontend"]);
export const agentStatusSchema = z.enum([
  "idle",
  "planning",
  "working",
  "waiting",
  "waiting_approval",
  "blocked",
  "paused",
  "verifying",
  "completed",
  "failed",
  "cancelled",
  "offline",
]);

export const agentSchema = z.object({
  agentId: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  role: agentRoleSchema,
  status: agentStatusSchema,
  runtimeType: z.enum(["local", "remote"]),
  capabilities: z.array(z.string()),
  permissions: z.record(z.unknown()),
  currentTaskId: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const agentRunStatusSchema = z.enum([
  "pending",
  "running",
  "paused",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
]);

export const agentRunSchema = z.object({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  status: agentRunStatusSchema,
  modelProvider: z.string(),
  modelName: z.string(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
  failureCode: z.string().nullable(),
  failureMessage: z.string().nullable(),
  /**
   * "When done, take the next ready task" (shared projects only): after this run completes,
   * the agent takes the next ready task, at most `maxTasks` times in a row. `step` counts the
   * tasks taken automatically before this run (0 = the run a person started).
   */
  keepWorking: z.object({ maxTasks: z.number().int().min(1).max(20), step: z.number().int().nonnegative() }).optional(),
});

export const agentTaskSchema = z.object({
  taskId: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string().min(1),
  description: z.string(),
  status: z.enum(["backlog", "in_progress", "completed", "failed", "cancelled"]),
  assignedAgentId: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const agentToolCallSchema = z.object({
  toolCallId: z.string().min(1),
  runId: z.string().min(1),
  toolName: z.string().min(1),
  arguments: z.record(z.unknown()),
  status: z.enum(["pending", "approved", "rejected", "running", "completed", "failed"]),
  startedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable(),
  result: z.unknown().optional(),
  error: z.string().nullable().optional(),
});

const agentListAgentsRequest = z.object({
  workspaceId: z.string().min(1),
});
const agentListAgentsResponse = z.object({
  agents: z.array(agentSchema),
});

// With no name and no role: a new general agent session ("Agent N"), like a new chat. Every
// session is a general agent; what it works on is up to the person.
const agentCreateAgentRequest = z
  .object({
    workspaceId: z.string().min(1),
    name: z.string().min(1).max(60).optional(),
    role: agentRoleSchema.optional(),
    capabilities: z.array(z.string()).optional(),
  })
  .refine((r) => r.role === undefined || r.name !== undefined, { message: "name is required when role is given." });
const agentCreateAgentResponse = z.object({
  agent: agentSchema,
});

const agentRenameAgentRequest = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  name: z.string().min(1).max(60),
});
const agentRenameAgentResponse = z.object({
  agent: agentSchema,
});

// Closing a session keeps its runs and history. The open sessions after closing come back
// (a new one when the last was closed).
const agentCloseAgentRequest = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
});
const agentCloseAgentResponse = z.object({
  agents: z.array(agentSchema),
});

const agentStartRunRequest = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  taskTitle: z.string().min(1),
  taskDescription: z.string().default(""),
  // Optional override; when omitted the user's model settings decide (never silently the mock).
  modelProvider: z.string().min(1).optional(),
  // A task of the linked shared project to work on (picks up its handoff note); only used
  // when the workspace is linked to a shared project and the user is signed in.
  sharedTaskId: z.string().regex(/^task_[0-9A-Z]{26}$/).optional(),
  // "When done, take the next ready task" of the linked shared project, at most
  // `keepWorkingMaxTasks` times in a row (default 5). Auto-started runs meet the same policy,
  // budget and approval gates as this one.
  keepWorking: z.boolean().optional(),
  keepWorkingMaxTasks: z.number().int().min(1).max(20).optional(),
});
const agentStartRunResponse = z.object({
  run: agentRunSchema,
  task: agentTaskSchema,
});

const agentPauseRunRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
});
const agentPauseRunResponse = z.object({
  success: z.boolean(),
});

const agentResumeRunRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
});
const agentResumeRunResponse = z.object({
  success: z.boolean(),
});

const agentStopRunRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
});
const agentStopRunResponse = z.object({
  success: z.boolean(),
});

const agentApproveToolCallRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
  toolCallId: z.string().min(1),
  approved: z.boolean(),
  reason: z.string().optional(),
});
const agentApproveToolCallResponse = z.object({
  success: z.boolean(),
});

const agentGetRunHistoryRequest = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().optional(),
});
const agentGetRunHistoryResponse = z.object({
  runs: z.array(agentRunSchema),
});

const agentRedirectRunRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
  instruction: z.string().min(1),
});
const agentRedirectRunResponse = z.object({
  success: z.boolean(),
});

const agentGetRunDetailRequest = z.object({
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
});
const agentGetRunDetailResponse = z.object({
  run: agentRunSchema,
  task: agentTaskSchema.nullable(),
  agent: agentSchema.nullable(),
  toolCalls: z.array(agentToolCallSchema),
});

// Coordination schemas: Intent (docs/tasks.md #37), Ownership/Claims (#38),
// Dependencies (#39), Semantic Conflicts (#41). Local-only for now — no
// `outbox`/server sync, since there is no backend to reconcile against yet
// (Phase 3, deferred). Coordination happens between local agent runs within
// one project, not across multiple humans/machines.
export const intentStatusSchema = z.enum(["active", "completed", "expired"]);
export const intentPrioritySchema = z.enum(["low", "normal", "high"]);

export const intentScopeSchema = z.object({
  files: z.array(z.string()),
  symbols: z.array(z.string()),
});

export const agentIntentSchema = z.object({
  intentId: z.string().min(1),
  projectId: z.string().min(1),
  agentId: z.string().min(1),
  agentRunId: z.string().min(1),
  goal: z.string().min(1),
  scope: intentScopeSchema,
  expectedOutputs: z.array(z.string()),
  status: intentStatusSchema,
  priority: intentPrioritySchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative().nullable(),
});

export const claimResourceTypeSchema = z.enum(["file", "symbol"]);
export const claimStatusSchema = z.enum(["active", "released", "expired"]);
export const claimStrengthSchema = z.enum(["soft", "hard"]);

export const agentClaimSchema = z.object({
  claimId: z.string().min(1),
  projectId: z.string().min(1),
  agentId: z.string().min(1),
  agentRunId: z.string().min(1),
  intentId: z.string().nullable(),
  resourceType: claimResourceTypeSchema,
  resourceKey: z.string().min(1),
  status: claimStatusSchema,
  strength: claimStrengthSchema,
  expiresAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const dependencyActorTypeSchema = z.enum(["task", "agent", "file", "symbol"]);
export const dependencyStatusSchema = z.enum(["pending", "satisfied", "blocked", "broken"]);
export const dependencySeveritySchema = z.enum(["low", "normal", "high"]);

export const taskDependencySchema = z.object({
  dependencyId: z.string().min(1),
  projectId: z.string().min(1),
  sourceType: dependencyActorTypeSchema,
  sourceId: z.string().min(1),
  targetType: dependencyActorTypeSchema,
  targetId: z.string().min(1),
  dependencyType: z.string().min(1),
  status: dependencyStatusSchema,
  severity: dependencySeveritySchema,
  evidence: z.record(z.unknown()),
  detectedAt: z.number().int().nonnegative(),
  resolvedAt: z.number().int().nonnegative().nullable(),
});

export const conflictTypeSchema = z.enum(["text", "ownership", "dependency", "semantic", "verification"]);
export const conflictStatusSchema = z.enum(["open", "resolved"]);

export const semanticConflictSchema = z.object({
  conflictId: z.string().min(1),
  projectId: z.string().min(1),
  conflictType: conflictTypeSchema,
  resourceKey: z.string().min(1),
  summary: z.string().min(1),
  suggestion: z.string().nullable(),
  involvedRunIds: z.array(z.string()),
  status: conflictStatusSchema,
  detectedAt: z.number().int().nonnegative(),
  resolvedAt: z.number().int().nonnegative().nullable(),
});

const intentListRequest = z.object({
  workspaceId: z.string().min(1),
  agentRunId: z.string().optional(),
});
const intentListResponse = z.object({
  intents: z.array(agentIntentSchema),
});

const claimListRequest = z.object({
  workspaceId: z.string().min(1),
  resourceKey: z.string().optional(),
});
const claimListResponse = z.object({
  claims: z.array(agentClaimSchema),
});

const dependencyCreateRequest = z.object({
  workspaceId: z.string().min(1),
  sourceType: dependencyActorTypeSchema,
  sourceId: z.string().min(1),
  targetType: dependencyActorTypeSchema,
  targetId: z.string().min(1),
  dependencyType: z.string().min(1),
  severity: dependencySeveritySchema.optional(),
});
const dependencyCreateResponse = z.object({
  dependency: taskDependencySchema,
});

const dependencyListRequest = z.object({
  workspaceId: z.string().min(1),
});
const dependencyListResponse = z.object({
  dependencies: z.array(taskDependencySchema),
});

const dependencyTraverseImpactRequest = z.object({
  workspaceId: z.string().min(1),
  sourceType: dependencyActorTypeSchema,
  sourceId: z.string().min(1),
});
const dependencyTraverseImpactResponse = z.object({
  impacted: z.array(taskDependencySchema),
});

const conflictListRequest = z.object({
  workspaceId: z.string().min(1),
  status: conflictStatusSchema.optional(),
});
const conflictListResponse = z.object({
  conflicts: z.array(semanticConflictSchema),
});

const conflictResolveRequest = z.object({
  workspaceId: z.string().min(1),
  conflictId: z.string().min(1),
});
const conflictResolveResponse = z.object({
  success: z.boolean(),
});

// Policy schemas (docs/tasks.md #42)
export const decisionStateSchema = z.enum([
  "ALLOW",
  "DENY",
  "ASK_USER",
  "REQUIRE_APPROVER",
]);

export const riskClassSchema = z.enum([
  "low",
  "medium",
  "high",
  "critical",
]);

export const policyScopeSchema = z.enum([
  "agent",
  "task",
  "project",
  "org",
]);

export const policyRuleSchema = z.object({
  ruleId: z.string().min(1),
  name: z.string().min(1),
  scope: policyScopeSchema,
  agentId: z.string().optional(),
  taskType: z.string().optional(),
  toolPattern: z.string().min(1),
  actionPattern: z.string().optional(),
  resourcePattern: z.string().optional(),
  effect: decisionStateSchema,
  riskClass: riskClassSchema,
  priority: z.number().int().optional(),
});

export const projectPolicySchema = z.object({
  version: z.string().min(1),
  projectId: z.string().optional(),
  rules: z.array(policyRuleSchema),
  updatedAt: z.number().int().nonnegative(),
});

const policyGetRequest = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().optional(),
});
const policyGetResponse = z.object({
  rules: z.array(policyRuleSchema),
  version: z.string(),
});

const policyUpdateProjectPolicyRequest = z.object({
  workspaceId: z.string().min(1),
  rules: z.array(policyRuleSchema),
});
const policyUpdateProjectPolicyResponse = z.object({
  success: z.boolean(),
});

// Approvals schemas (docs/tasks.md #43)
export const approvalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "expired",
]);

export const approvalRecordSchema = z.object({
  approvalId: z.string().min(1),
  workspaceId: z.string().min(1),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  toolName: z.string().min(1),
  parametersHash: z.string().min(1),
  parameters: z.record(z.unknown()),
  riskClass: riskClassSchema,
  decisionState: decisionStateSchema,
  status: approvalStatusSchema,
  requestedAt: z.number().int().nonnegative(),
  decidedAt: z.number().int().nonnegative().nullable(),
  decidedBy: z.string().nullable(),
  expiresAt: z.number().int().nonnegative(),
});

export const persistentPermissionRecordSchema = z.object({
  permissionId: z.string().min(1),
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  toolName: z.string().min(1),
  resourcePattern: z.string().min(1),
  grantedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});

const approvalListRequest = z.object({
  workspaceId: z.string().min(1),
  status: approvalStatusSchema.optional(),
  runId: z.string().optional(),
});
const approvalListResponse = z.object({
  approvals: z.array(approvalRecordSchema),
});

const approvalDecideRequest = z.object({
  workspaceId: z.string().min(1),
  approvalId: z.string().min(1),
  decision: z.enum(["approved", "rejected"]),
  rememberDecision: z.boolean().optional(),
  durationHours: z.number().positive().optional(),
});
const approvalDecideResponse = z.object({
  success: z.boolean(),
});

const permissionListRequest = z.object({
  workspaceId: z.string().min(1),
});
const permissionListResponse = z.object({
  permissions: z.array(persistentPermissionRecordSchema),
});

const permissionRevokeRequest = z.object({
  workspaceId: z.string().min(1),
  permissionId: z.string().min(1),
});
const permissionRevokeResponse = z.object({
  success: z.boolean(),
});

// MCP (Model Context Protocol) schemas (docs/tasks.md #56, TASK-MCP-001..008)
export const mcpTransportTypeSchema = z.enum(["stdio", "sse", "websocket"]);
export const mcpServerStatusSchema = z.enum([
  "disconnected",
  "connecting",
  "connected",
  "error",
  "revoked",
]);
export const mcpHealthStatusSchema = z.enum(["healthy", "degraded", "unhealthy"]);
export const mcpAuditActionSchema = z.enum([
  "register",
  "discover",
  "invoke",
  "approve",
  "reject",
  "revoke",
  "health_check",
]);

export const mcpToolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  inputSchema: z.record(z.unknown()).optional(),
  requiredCapability: z.string().min(1),
  riskClass: riskClassSchema,
  category: z.string().optional(),
  autoApprove: z.boolean().optional(),
  enabled: z.boolean(),
});

export const mcpResourceDefinitionSchema = z.object({
  uri: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  mimeType: z.string().optional(),
});

export const mcpPromptArgumentSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  required: z.boolean().optional(),
});

export const mcpPromptDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  arguments: z.array(mcpPromptArgumentSchema).optional(),
});

export const mcpCapabilityManifestSchema = z.object({
  serverId: z.string().min(1),
  serverVersion: z.string().optional(),
  protocolVersion: z.string(),
  tools: z.array(mcpToolDefinitionSchema),
  resources: z.array(mcpResourceDefinitionSchema),
  prompts: z.array(mcpPromptDefinitionSchema),
  scopes: z.object({
    filesystem: z.object({
      allowedPaths: z.array(z.string()),
      readOnly: z.boolean(),
    }),
    network: z.object({
      allowedDomains: z.array(z.string()),
      blockPrivateIps: z.boolean(),
    }),
  }),
});

export const mcpServerConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  transport: mcpTransportTypeSchema,
  command: z.string(),
  args: z.array(z.string()),
  env: z.record(z.string()),
  url: z.string().optional(),
  allowedCapabilities: z.array(z.string()),
  disabledTools: z.array(z.string()),
  autoStart: z.boolean(),
  status: mcpServerStatusSchema,
  healthStatus: mcpHealthStatusSchema,
  lastPingAt: z.number().int().nonnegative().nullable(),
  latencyMs: z.number().int().nonnegative().nullable(),
  restartCount: z.number().int().nonnegative(),
  workspaceId: z.string().optional(),
  manifest: mcpCapabilityManifestSchema.nullable().optional(),
  errorMessage: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const mcpAuditLogSchema = z.object({
  id: z.string().min(1),
  timestamp: z.number().int().nonnegative(),
  serverId: z.string().min(1),
  serverName: z.string().min(1),
  toolName: z.string(),
  action: mcpAuditActionSchema,
  callerId: z.string().optional(),
  parameters: z.string().optional(),
  allowed: z.boolean(),
  decisionState: decisionStateSchema,
  reason: z.string().optional(),
  executionDurationMs: z.number().int().nonnegative().optional(),
  outputSummary: z.string().optional(),
  errorMessage: z.string().optional(),
});

const mcpListServersRequest = z.object({
  workspaceId: z.string().optional(),
});
const mcpListServersResponse = z.object({
  servers: z.array(mcpServerConfigSchema),
});

const mcpGetServerRequest = z.object({
  serverId: z.string().min(1),
});
const mcpGetServerResponse = z.object({
  server: mcpServerConfigSchema.nullable(),
});

const mcpRegisterServerRequest = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  transport: mcpTransportTypeSchema.optional(),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string()).optional(),
  url: z.string().optional(),
  allowedCapabilities: z.array(z.string()).optional(),
  disabledTools: z.array(z.string()).optional(),
  autoStart: z.boolean().optional(),
  workspaceId: z.string().optional(),
});
const mcpRegisterServerResponse = z.object({
  server: mcpServerConfigSchema,
});

const mcpUnregisterServerRequest = z.object({
  serverId: z.string().min(1),
});
const mcpUnregisterServerResponse = z.object({
  success: z.boolean(),
});

const mcpStartServerRequest = z.object({
  serverId: z.string().min(1),
});
const mcpStartServerResponse = z.object({
  server: mcpServerConfigSchema,
});

const mcpStopServerRequest = z.object({
  serverId: z.string().min(1),
});
const mcpStopServerResponse = z.object({
  server: mcpServerConfigSchema,
});

const mcpGetManifestRequest = z.object({
  serverId: z.string().min(1),
});
const mcpGetManifestResponse = z.object({
  manifest: mcpCapabilityManifestSchema.nullable(),
});

const mcpUpdateToolStatusRequest = z.object({
  serverId: z.string().min(1),
  toolName: z.string().min(1),
  enabled: z.boolean().optional(),
  autoApprove: z.boolean().optional(),
});
const mcpUpdateToolStatusResponse = z.object({
  tool: mcpToolDefinitionSchema,
});

const mcpEvaluatePermissionRequest = z.object({
  serverId: z.string().min(1),
  toolName: z.string().min(1),
  callerId: z.string().optional(),
  workspaceId: z.string().optional(),
  parameters: z.record(z.unknown()).optional(),
});
const mcpEvaluatePermissionResponse = z.object({
  allowed: z.boolean(),
  requiresApproval: z.boolean(),
  decisionState: decisionStateSchema,
  riskClass: riskClassSchema,
  reason: z.string().optional(),
});

const mcpInvokeToolRequest = z.object({
  serverId: z.string().min(1),
  toolName: z.string().min(1),
  parameters: z.record(z.unknown()),
  workspaceRoot: z.string().optional(),
  callerId: z.string().optional(),
  autoApproved: z.boolean().optional(),
});
const mcpInvokeToolResponse = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  durationMs: z.number().int().nonnegative(),
});

const mcpListAuditLogsRequest = z.object({
  serverId: z.string().optional(),
  toolName: z.string().optional(),
  action: mcpAuditActionSchema.optional(),
  limit: z.number().int().positive().optional(),
});
const mcpListAuditLogsResponse = z.object({
  logs: z.array(mcpAuditLogSchema),
});

const mcpCheckHealthRequest = z.object({
  serverId: z.string().min(1),
});
const mcpCheckHealthResponse = z.object({
  healthStatus: mcpHealthStatusSchema,
  latencyMs: z.number().int().nonnegative().optional(),
  status: mcpServerStatusSchema,
});

const mcpRevokeServerRequest = z.object({
  serverId: z.string().min(1),
  reason: z.string().optional(),
});
const mcpRevokeServerResponse = z.object({
  success: z.boolean(),
});

// Remote Agents schemas (docs/tasks.md #57, TASK-REMOTE-AGENT-001..008)
export const remoteRunnerStatusSchema = z.enum(["online", "offline", "busy", "draining"]);
export const capabilityLeaseStatusSchema = z.enum(["active", "expired", "revoked", "consumed"]);

export const remoteRunnerEnvironmentSchema = z.object({
  os: z.string(),
  arch: z.string(),
  cpuCount: z.number().int().positive(),
  totalMemoryMb: z.number().int().positive(),
  runnerVersion: z.string().optional(),
});

export const remoteRunnerSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: remoteRunnerStatusSchema,
  tags: z.array(z.string()),
  capabilities: z.array(z.string()),
  environment: remoteRunnerEnvironmentSchema,
  currentRunId: z.string().nullable(),
  lastHeartbeatAt: z.number().int().nonnegative(),
  registeredAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const remoteCapabilityLeaseSchema = z.object({
  id: z.string().min(1),
  runnerId: z.string().min(1),
  runId: z.string().min(1),
  token: z.string().min(1),
  allowedCapabilities: z.array(z.string()),
  status: capabilityLeaseStatusSchema,
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  revokedAt: z.number().int().nonnegative().nullable(),
});

export const remoteRunResultSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  runnerId: z.string().min(1),
  leaseId: z.string().min(1),
  status: z.enum(["completed", "failed", "cancelled"]),
  outputSummary: z.string(),
  artifacts: z.array(z.record(z.unknown())),
  toolCallsCount: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  reconciledAt: z.number().int().nonnegative(),
});

const remoteAgentListRunnersRequest = z.object({
  tags: z.array(z.string()).optional(),
  status: remoteRunnerStatusSchema.optional(),
});
const remoteAgentListRunnersResponse = z.object({
  runners: z.array(remoteRunnerSchema),
});

const remoteAgentGetRunnerRequest = z.object({
  runnerId: z.string().min(1),
});
const remoteAgentGetRunnerResponse = z.object({
  runner: remoteRunnerSchema.nullable(),
});

const remoteAgentRegisterRunnerRequest = z.object({
  name: z.string().min(1),
  tags: z.array(z.string()).optional(),
  capabilities: z.array(z.string()).optional(),
  environment: remoteRunnerEnvironmentSchema.optional(),
});
const remoteAgentRegisterRunnerResponse = z.object({
  runner: remoteRunnerSchema,
  token: z.string(),
});

const remoteAgentUnregisterRunnerRequest = z.object({
  runnerId: z.string().min(1),
});
const remoteAgentUnregisterRunnerResponse = z.object({
  success: z.boolean(),
});

const remoteAgentHeartbeatRequest = z.object({
  runnerId: z.string().min(1),
  token: z.string().min(1),
  cpuUsagePercent: z.number().optional(),
  memoryUsageMb: z.number().optional(),
  currentRunId: z.string().optional(),
});
const remoteAgentHeartbeatResponse = z.object({
  success: z.boolean(),
  status: remoteRunnerStatusSchema,
  activeLeaseExpiresAt: z.number().int().nonnegative().optional(),
});

const remoteAgentAssignRunRequest = z.object({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  requiredCapabilities: z.array(z.string()),
  requiredTags: z.array(z.string()).optional(),
  leaseDurationSeconds: z.number().int().positive().optional(),
});
const remoteAgentAssignRunResponse = z.object({
  runner: remoteRunnerSchema,
  lease: remoteCapabilityLeaseSchema,
});

const remoteAgentGrantLeaseRequest = z.object({
  runnerId: z.string().min(1),
  runId: z.string().min(1),
  capabilities: z.array(z.string()),
  durationSeconds: z.number().int().positive().optional(),
});
const remoteAgentGrantLeaseResponse = z.object({
  lease: remoteCapabilityLeaseSchema,
});

const remoteAgentValidateLeaseRequest = z.object({
  leaseId: z.string().min(1),
  token: z.string().min(1),
  requiredCapability: z.string().min(1),
});
const remoteAgentValidateLeaseResponse = z.object({
  valid: z.boolean(),
  reason: z.string().optional(),
});

const remoteAgentReconcileResultRequest = z.object({
  runId: z.string().min(1),
  runnerId: z.string().min(1),
  leaseToken: z.string().min(1),
  status: z.enum(["completed", "failed", "cancelled"]),
  outputSummary: z.string(),
  artifacts: z.array(z.record(z.unknown())).optional(),
  toolCallsCount: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
const remoteAgentReconcileResultResponse = z.object({
  result: remoteRunResultSchema,
  success: z.boolean(),
});

const remoteAgentDrainRunnerRequest = z.object({
  runnerId: z.string().min(1),
});
const remoteAgentDrainRunnerResponse = z.object({
  runner: remoteRunnerSchema,
});

const remoteAgentListLeasesRequest = z.object({
  runnerId: z.string().optional(),
  runId: z.string().optional(),
});
const remoteAgentListLeasesResponse = z.object({
  leases: z.array(remoteCapabilityLeaseSchema),
});

const remoteAgentRevokeLeaseRequest = z.object({
  leaseId: z.string().min(1),
  reason: z.string().optional(),
});
const remoteAgentRevokeLeaseResponse = z.object({
  success: z.boolean(),
});

const remoteAgentListExecutionResultsRequest = z.object({
  runnerId: z.string().optional(),
  runId: z.string().optional(),
  limit: z.number().int().positive().optional(),
});
const remoteAgentListExecutionResultsResponse = z.object({
  results: z.array(remoteRunResultSchema),
});

// Section 58: Local / Remote / Hybrid Execution schemas (docs/tasks.md TASK-EXEC-001..004)
export const executionPlacementModeSchema = z.enum(["local", "remote", "hybrid"]);

export const executionPlacementFactorScoresSchema = z.object({
  privacy: z.number().min(0).max(100),
  resource: z.number().min(0).max(100),
  risk: z.number().min(0).max(100),
  latency: z.number().min(0).max(100),
  toolAvailability: z.number().min(0).max(100),
});

export const executionFactorEvaluationSchema = z.object({
  privacyVerdict: z.enum(["allow_remote", "force_local", "force_isolated"]),
  resourceVerdict: z.enum(["local_preferred", "remote_preferred", "insufficient_capacity"]),
  riskVerdict: z.enum(["low_local_safe", "medium_review", "high_isolate_remote"]),
  latencyVerdict: z.enum(["interactive_local", "batch_remote_tolerant"]),
  toolAvailabilityVerdict: z.enum(["local_only", "remote_only", "both_available", "none_available"]),
  scores: executionPlacementFactorScoresSchema,
  summary: z.string(),
});

export const executionPlacementDecisionSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  taskId: z.string().optional(),
  targetMode: executionPlacementModeSchema,
  actualMode: executionPlacementModeSchema,
  targetRunnerId: z.string().nullable().optional(),
  fallbackOccurred: z.boolean(),
  fallbackReason: z.string().nullable().optional(),
  explanation: z.string(),
  evaluation: executionFactorEvaluationSchema,
  hybridPlan: z
    .object({
      localSteps: z.array(z.string()),
      remoteSteps: z.array(z.string()),
      runnerId: z.string().optional(),
    })
    .nullable()
    .optional(),
  createdAt: z.number().int().nonnegative(),
});

export const workspacePlacementPolicySchema = z.object({
  workspaceId: z.string().min(1),
  defaultMode: executionPlacementModeSchema,
  strictPrivacy: z.boolean(),
  maxLocalCpuPercent: z.number().min(0).max(100),
  maxLocalMemoryMb: z.number().positive(),
  preferGpuRemote: z.boolean(),
  allowFallbacks: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
});

const executionEvaluatePlacementRequest = z.object({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  taskId: z.string().optional(),
  workspaceId: z.string().optional(),
  requiredCapabilities: z.array(z.string()).optional(),
  requiredTools: z.array(z.string()).optional(),
  isInteractive: z.boolean().optional(),
  filesToAccess: z.array(z.string()).optional(),
  estimatedDurationSec: z.number().optional(),
});
const executionEvaluatePlacementResponse = z.object({
  decision: executionPlacementDecisionSchema,
});

const executionGetPlacementDecisionRequest = z.object({
  runId: z.string().min(1),
});
const executionGetPlacementDecisionResponse = z.object({
  decision: executionPlacementDecisionSchema.nullable(),
});

const executionListPlacementHistoryRequest = z.object({
  limit: z.number().int().positive().optional(),
  targetMode: executionPlacementModeSchema.optional(),
  fallbackOnly: z.boolean().optional(),
});
const executionListPlacementHistoryResponse = z.object({
  decisions: z.array(executionPlacementDecisionSchema),
});

const executionGetPolicyRequest = z.object({
  workspaceId: z.string().min(1),
});
const executionGetPolicyResponse = z.object({
  policy: workspacePlacementPolicySchema,
});

const executionUpdatePolicyRequest = z.object({
  workspaceId: z.string().min(1),
  defaultMode: executionPlacementModeSchema.optional(),
  strictPrivacy: z.boolean().optional(),
  maxLocalCpuPercent: z.number().min(0).max(100).optional(),
  maxLocalMemoryMb: z.number().positive().optional(),
  preferGpuRemote: z.boolean().optional(),
  allowFallbacks: z.boolean().optional(),
});
const executionUpdatePolicyResponse = z.object({
  policy: workspacePlacementPolicySchema,
});

const executionExecuteWithPlacementRequest = z.object({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  instruction: z.string().min(1),
  taskId: z.string().optional(),
  workspaceId: z.string().optional(),
  requiredCapabilities: z.array(z.string()).optional(),
  requiredTools: z.array(z.string()).optional(),
  filesToAccess: z.array(z.string()).optional(),
  forceMode: executionPlacementModeSchema.optional(),
});
const executionExecuteWithPlacementResponse = z.object({
  decision: executionPlacementDecisionSchema,
  executedMode: executionPlacementModeSchema,
  success: z.boolean(),
  output: z.string(),
});

export type ExecutionPlacementMode = z.infer<typeof executionPlacementModeSchema>;
export type ExecutionPlacementFactorScores = z.infer<typeof executionPlacementFactorScoresSchema>;
export type ExecutionFactorEvaluation = z.infer<typeof executionFactorEvaluationSchema>;
export type ExecutionPlacementDecision = z.infer<typeof executionPlacementDecisionSchema>;
export type WorkspacePlacementPolicy = z.infer<typeof workspacePlacementPolicySchema>;

// Section 59: Agent Resource Management schemas (docs/tasks.md TASK-RESOURCE-001..008)
export const agentResourceBudgetSchema = z.object({
  id: z.string().min(1),
  scopeType: z.enum(["workspace", "run"]),
  scopeId: z.string().min(1),
  maxCpuPercent: z.number().min(5).max(100),
  maxMemoryMb: z.number().min(128).max(131072),
  maxProcesses: z.number().int().min(1).max(100),
  maxToolCalls: z.number().int().min(1).max(10000),
  runtimeTimeoutMs: z.number().int().min(1000).max(86400000),
  maxNetworkRequests: z.number().int().min(0).max(10000),
  maxDiskWriteBytes: z.number().int().min(1024).max(107374182400),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const agentResourceUsageSchema = z.object({
  runId: z.string().min(1),
  cpuPercent: z.number().min(0),
  memoryMb: z.number().min(0),
  activeProcesses: z.number().int().min(0),
  toolCalls: z.number().int().min(0),
  elapsedMs: z.number().int().min(0),
  networkRequests: z.number().int().min(0),
  diskWriteBytes: z.number().int().min(0),
  sampledAt: z.number().int().nonnegative(),
});

export const resourceViolationActionSchema = z.enum(["warned", "throttled", "terminated"]);

export const resourceBudgetViolationSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  resourceType: z.enum(["cpu", "memory", "processes", "tool_calls", "timeout", "network", "disk"]),
  limit: z.number(),
  actual: z.number(),
  action: resourceViolationActionSchema,
  message: z.string(),
  timestamp: z.number().int().nonnegative(),
});

export const queueItemStatusSchema = z.enum(["queued", "running", "completed", "cancelled", "failed"]);

export const agentQueueItemSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  priority: z.number().int(),
  status: queueItemStatusSchema,
  queuedAt: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().nullable().optional(),
  completedAt: z.number().int().nonnegative().nullable().optional(),
  error: z.string().nullable().optional(),
});

const resourceGetRunUsageRequest = z.object({
  runId: z.string().min(1),
});
const resourceGetRunUsageResponse = z.object({
  usage: agentResourceUsageSchema.nullable(),
  budget: agentResourceBudgetSchema.nullable(),
});

const resourceSetBudgetRequest = z.object({
  scopeType: z.enum(["workspace", "run"]),
  scopeId: z.string().min(1),
  maxCpuPercent: z.number().min(5).max(100).optional(),
  maxMemoryMb: z.number().min(128).max(131072).optional(),
  maxProcesses: z.number().int().min(1).max(100).optional(),
  maxToolCalls: z.number().int().min(1).max(10000).optional(),
  runtimeTimeoutMs: z.number().int().min(1000).max(86400000).optional(),
  maxNetworkRequests: z.number().int().min(0).max(10000).optional(),
  maxDiskWriteBytes: z.number().int().min(1024).max(107374182400).optional(),
});
const resourceSetBudgetResponse = z.object({
  budget: agentResourceBudgetSchema,
});

const resourceGetBudgetRequest = z.object({
  scopeType: z.enum(["workspace", "run"]),
  scopeId: z.string().min(1),
});
const resourceGetBudgetResponse = z.object({
  budget: agentResourceBudgetSchema,
});

const resourceGetQueueStatusRequest = z.object({
  workspaceId: z.string().optional(),
});
const resourceGetQueueStatusResponse = z.object({
  activeRunsCount: z.number().int().nonnegative(),
  queuedRunsCount: z.number().int().nonnegative(),
  maxConcurrent: z.number().int().positive(),
  items: z.array(agentQueueItemSchema),
});

const resourceEnqueueRunRequest = z.object({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  priority: z.number().int().optional(),
});
const resourceEnqueueRunResponse = z.object({
  item: agentQueueItemSchema,
  canStartImmediately: z.boolean(),
});

const resourceCancelQueuedRunRequest = z.object({
  queueItemId: z.string().min(1),
  reason: z.string().optional(),
});
const resourceCancelQueuedRunResponse = z.object({
  success: z.boolean(),
  item: agentQueueItemSchema.nullable(),
});

const resourceListViolationsRequest = z.object({
  runId: z.string().optional(),
  limit: z.number().int().positive().optional(),
});
const resourceListViolationsResponse = z.object({
  violations: z.array(resourceBudgetViolationSchema),
});

export type AgentResourceBudget = z.infer<typeof agentResourceBudgetSchema>;
export type AgentResourceUsage = z.infer<typeof agentResourceUsageSchema>;
export type ResourceViolationAction = z.infer<typeof resourceViolationActionSchema>;
export type ResourceBudgetViolation = z.infer<typeof resourceBudgetViolationSchema>;
export type QueueItemStatus = z.infer<typeof queueItemStatusSchema>;
export type AgentQueueItem = z.infer<typeof agentQueueItemSchema>;

// Section 60: Agent Recovery schemas (docs/tasks.md TASK-RECOVERY-AGENT-001..006)
export const agentCheckpointTypeSchema = z.enum([
  "step_start",
  "tool_pre_exec",
  "tool_post_exec",
  "file_pre_modify",
  "verification",
  "policy_invalidated",
  "manual",
]);

export const agentCheckpointSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  stepIndex: z.number().int().nonnegative(),
  checkpointType: agentCheckpointTypeSchema,
  stateSnapshot: z.string(), // JSON serialized snapshot of memory, vars, files touched, git head
  createdAt: z.number().int().nonnegative(),
});

export const orphanProcessStatusSchema = z.enum(["tracked", "reaped", "orphaned"]);

export const agentTrackedProcessSchema = z.object({
  pid: z.number().int().positive(),
  runId: z.string().min(1),
  command: z.string(),
  spawnedAt: z.number().int().nonnegative(),
  status: orphanProcessStatusSchema,
  reapedAt: z.number().int().nonnegative().nullable().optional(),
});

export const recoveryStatusSchema = z.object({
  interruptedRunsCount: z.number().int().nonnegative(),
  orphanProcessesCount: z.number().int().nonnegative(),
  totalCheckpointsCount: z.number().int().nonnegative(),
});

const recoveryListCheckpointsRequest = z.object({
  runId: z.string().min(1),
  limit: z.number().int().positive().optional(),
});
const recoveryListCheckpointsResponse = z.object({
  checkpoints: z.array(agentCheckpointSchema),
});

const recoveryCreateCheckpointRequest = z.object({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  workspaceId: z.string().min(1),
  stepIndex: z.number().int().nonnegative(),
  checkpointType: agentCheckpointTypeSchema,
  stateSnapshot: z.string(),
});
const recoveryCreateCheckpointResponse = z.object({
  checkpoint: agentCheckpointSchema,
});

const recoveryResumeFromCheckpointRequest = z.object({
  runId: z.string().min(1),
  checkpointId: z.string().min(1),
});
const recoveryResumeFromCheckpointResponse = z.object({
  success: z.boolean(),
  resumedRunId: z.string(),
  resumedStepIndex: z.number().int().nonnegative(),
  message: z.string(),
});

const recoveryResumeInterruptedRunRequest = z.object({
  runId: z.string().min(1),
});
const recoveryResumeInterruptedRunResponse = z.object({
  success: z.boolean(),
  resumedRunId: z.string(),
  resumedFromCheckpointId: z.string().nullable(),
  message: z.string(),
});

const recoveryListOrphanProcessesRequest = z.object({
  runId: z.string().optional(),
  status: orphanProcessStatusSchema.optional(),
});
const recoveryListOrphanProcessesResponse = z.object({
  processes: z.array(agentTrackedProcessSchema),
});

const recoveryReapOrphansRequest = z.object({
  pid: z.number().int().positive().optional(),
});
const recoveryReapOrphansResponse = z.object({
  reapedPids: z.array(z.number().int()),
  reapedCount: z.number().int().nonnegative(),
});

const recoveryGetStatusRequest = z.object({
  workspaceId: z.string().optional(),
});
const recoveryGetStatusResponse = z.object({
  status: recoveryStatusSchema,
});

export type AgentCheckpointType = z.infer<typeof agentCheckpointTypeSchema>;
export type AgentCheckpoint = z.infer<typeof agentCheckpointSchema>;
export type OrphanProcessStatus = z.infer<typeof orphanProcessStatusSchema>;
export type AgentTrackedProcess = z.infer<typeof agentTrackedProcessSchema>;
export type RecoveryStatus = z.infer<typeof recoveryStatusSchema>;

// Section 61: Offline & Sync schemas (docs/tasks.md TASK-OFFLINE-001..008)
export const connectivityStateSchema = z.enum(["online", "offline", "reconnecting"]);

export const offlineProjectModeSchema = z.enum(["full", "offline_only", "degraded"]);

export const offlineMutationStatusSchema = z.enum([
  "pending",
  "syncing",
  "synced",
  "conflict",
  "rejected",
]);

export const offlineMutationSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  entityType: z.string().min(1),
  action: z.string().min(1),
  payloadJson: z.string(),
  clientTimestamp: z.number().int().nonnegative(),
  status: offlineMutationStatusSchema,
  attempts: z.number().int().nonnegative(),
  lastAttemptAt: z.number().int().nonnegative().nullable().optional(),
  error: z.string().nullable().optional(),
  conflictDetailsJson: z.string().nullable().optional(),
});

export const offlinePolicyStatusSchema = z.object({
  valid: z.boolean(),
  cachedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  downgraded: z.boolean(),
  ttlRemainingMs: z.number().int(),
  maxOfflineDurationMs: z.number().int().nonnegative(),
});

export const offlineStatusSummarySchema = z.object({
  connectivity: connectivityStateSchema,
  isSimulated: z.boolean(),
  projectMode: offlineProjectModeSchema,
  pendingMutationCount: z.number().int().nonnegative(),
  conflictCount: z.number().int().nonnegative(),
  policy: offlinePolicyStatusSchema,
});

const offlineGetStatusRequest = z.object({
  workspaceId: z.string().optional(),
});
const offlineGetStatusResponse = z.object({
  status: offlineStatusSummarySchema,
});

const offlineSetSimulatedStatusRequest = z.object({
  connectivity: connectivityStateSchema.nullable(),
});
const offlineSetSimulatedStatusResponse = z.object({
  connectivity: connectivityStateSchema,
  isSimulated: z.boolean(),
});

const offlineListMutationsRequest = z.object({
  workspaceId: z.string().optional(),
  status: offlineMutationStatusSchema.optional(),
});
const offlineListMutationsResponse = z.object({
  mutations: z.array(offlineMutationSchema),
});

const offlineQueueMutationRequest = z.object({
  workspaceId: z.string().min(1),
  entityType: z.string().min(1),
  action: z.string().min(1),
  payloadJson: z.string(),
});
const offlineQueueMutationResponse = z.object({
  mutation: offlineMutationSchema,
});

const offlineRetryMutationRequest = z.object({
  mutationId: z.string().min(1),
});
const offlineRetryMutationResponse = z.object({
  success: z.boolean(),
  mutation: offlineMutationSchema.optional(),
  message: z.string(),
});

const offlineDiscardMutationRequest = z.object({
  mutationId: z.string().min(1),
});
const offlineDiscardMutationResponse = z.object({
  success: z.boolean(),
  discardedId: z.string(),
});

const offlineTriggerSyncRequest = z.object({
  workspaceId: z.string().optional(),
});
const offlineTriggerSyncResponse = z.object({
  success: z.boolean(),
  syncedCount: z.number().int().nonnegative(),
  conflictCount: z.number().int().nonnegative(),
  message: z.string(),
});

export type ConnectivityState = z.infer<typeof connectivityStateSchema>;
export type OfflineProjectMode = z.infer<typeof offlineProjectModeSchema>;
export type OfflineMutationStatus = z.infer<typeof offlineMutationStatusSchema>;
export type OfflineMutation = z.infer<typeof offlineMutationSchema>;
export type OfflinePolicyStatus = z.infer<typeof offlinePolicyStatusSchema>;
export type OfflineStatusSummary = z.infer<typeof offlineStatusSummarySchema>;

// Section 62: Local Security schemas (docs/tasks.md TASK-SEC-020..027)
export const credentialKeyItemSchema = z.object({
  key: z.string().min(1),
  storedAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  source: z.enum(["os_keychain", "encrypted_fallback", "environment"]),
});

export const secretDetectionMatchSchema = z.object({
  secretType: z.string().min(1),
  maskedPreview: z.string(),
  startIndex: z.number().int().nonnegative(),
  endIndex: z.number().int().nonnegative(),
  riskLevel: z.enum(["low", "medium", "high", "critical"]),
});

export const environmentFilterResultSchema = z.object({
  filteredCount: z.number().int().nonnegative(),
  removedKeys: z.array(z.string()),
  safeKeys: z.array(z.string()),
  sanitizedEnv: z.record(z.string(), z.string()),
});

export const securityPrivacySettingsSchema = z.object({
  clipboardProtectionEnabled: z.boolean(),
  notificationPrivacyEnabled: z.boolean(),
  crashDumpRetentionDays: z.number().int().positive(),
  envFilteringEnabled: z.boolean(),
});

const securityGetPrivacySettingsRequest = z.object({});
const securityGetPrivacySettingsResponse = z.object({
  settings: securityPrivacySettingsSchema,
});

const securityUpdatePrivacySettingsRequest = z.object({
  settings: securityPrivacySettingsSchema.partial(),
});
const securityUpdatePrivacySettingsResponse = z.object({
  settings: securityPrivacySettingsSchema,
});

const securityDetectSecretsRequest = z.object({
  text: z.string(),
});
const securityDetectSecretsResponse = z.object({
  matches: z.array(secretDetectionMatchSchema),
  redactedText: z.string(),
  hasSecrets: z.boolean(),
});

const securityFilterEnvironmentRequest = z.object({
  env: z.record(z.string(), z.string().optional()),
  strict: z.boolean().optional(),
});
const securityFilterEnvironmentResponse = environmentFilterResultSchema;

const securityListCredentialKeysRequest = z.object({});
const securityListCredentialKeysResponse = z.object({
  keys: z.array(credentialKeyItemSchema),
});

const securitySetCredentialRequest = z.object({
  key: z.string().min(1).max(256),
  value: z.string().min(1),
});
const securitySetCredentialResponse = z.object({
  success: z.boolean(),
  key: z.string(),
});

const securityDeleteCredentialRequest = z.object({
  key: z.string().min(1),
});
const securityDeleteCredentialResponse = z.object({
  success: z.boolean(),
  key: z.string(),
});

// Section 63: Security Testing & Audit Suite (TASK-SEC-TEST-001..010)
export const securityAuditVectorResultSchema = z.object({
  vectorId: z.string(),
  name: z.string(),
  status: z.enum(["passed", "failed", "warning"]),
  details: z.string(),
  testCount: z.number().int().nonnegative(),
});

export const securityAuditReportSchema = z.object({
  timestamp: z.number().int().nonnegative(),
  overallStatus: z.enum(["passed", "failed", "warning"]),
  vectors: z.array(securityAuditVectorResultSchema),
  totalVectors: z.number().int().nonnegative(),
  passedVectors: z.number().int().nonnegative(),
});

const securityRunAuditSuiteRequest = z.object({});
const securityRunAuditSuiteResponse = z.object({
  report: securityAuditReportSchema,
});

export type CredentialKeyItem = z.infer<typeof credentialKeyItemSchema>;
export type SecretDetectionMatch = z.infer<typeof secretDetectionMatchSchema>;
export type EnvironmentFilterResult = z.infer<typeof environmentFilterResultSchema>;
export type SecurityPrivacySettings = z.infer<typeof securityPrivacySettingsSchema>;
export type SecurityAuditVectorResult = z.infer<typeof securityAuditVectorResultSchema>;
export type SecurityAuditReport = z.infer<typeof securityAuditReportSchema>;

// Section 64: Audit schemas (docs/tasks.md TASK-AUDIT-001..009)
export const auditCategorySchema = z.enum([
  "auth",
  "policy",
  "approval",
  "tool",
  "git",
  "deployment",
  "secret",
  "agent",
]);

export const auditActorTypeSchema = z.enum(["user", "agent", "system"]);

export const auditActorSchema = z.object({
  type: auditActorTypeSchema,
  id: z.string().min(1),
  name: z.string().optional(),
});

export const auditEventStatusSchema = z.enum(["success", "denied", "failure"]);

export const auditEventSchema = z.object({
  eventId: z.string().min(1),
  workspaceId: z.string().min(1),
  category: auditCategorySchema,
  action: z.string().min(1),
  actor: auditActorSchema,
  status: auditEventStatusSchema,
  resourceId: z.string().optional(),
  resourceType: z.string().optional(),
  metadata: z.record(z.unknown()),
  hash: z.string().min(1),
  prevHash: z.string().optional(),
  timestamp: z.number().int().nonnegative(),
});

export const auditQueryFilterSchema = z.object({
  workspaceId: z.string().min(1),
  category: auditCategorySchema.optional(),
  action: z.string().optional(),
  actorType: auditActorTypeSchema.optional(),
  status: auditEventStatusSchema.optional(),
  query: z.string().optional(),
  fromTimestamp: z.number().int().nonnegative().optional(),
  toTimestamp: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(500).default(50).optional(),
  offset: z.number().int().min(0).default(0).optional(),
});

const auditListEventsRequest = auditQueryFilterSchema;
const auditListEventsResponse = z.object({
  events: z.array(auditEventSchema),
  totalCount: z.number().int().nonnegative(),
});

const auditGetEventRequest = z.object({
  eventId: z.string().min(1),
});
const auditGetEventResponse = z.object({
  event: auditEventSchema.nullable(),
});

const auditExportEventsRequest = auditQueryFilterSchema.extend({
  format: z.enum(["json", "csv"]),
});
const auditExportEventsResponse = z.object({
  data: z.string(),
  mimeType: z.string(),
  filename: z.string(),
});

const auditVerifyChainRequest = z.object({
  workspaceId: z.string().min(1),
});
const auditVerifyChainResponse = z.object({
  valid: z.boolean(),
  checkedCount: z.number().int().nonnegative(),
  corruptedEventId: z.string().optional(),
});

export type AuditCategory = z.infer<typeof auditCategorySchema>;
export type AuditActorType = z.infer<typeof auditActorTypeSchema>;
export type AuditActor = z.infer<typeof auditActorSchema>;
export type AuditEventStatus = z.infer<typeof auditEventStatusSchema>;
export type AuditEvent = z.infer<typeof auditEventSchema>;
export type AuditQueryFilter = z.infer<typeof auditQueryFilterSchema>;
export type AuditVerifyChainResult = z.infer<typeof auditVerifyChainResponse>;

// Section 65: OpenTelemetry & Metrics schemas (docs/tasks.md TASK-OBS-020..027)
export const telemetrySpanKindSchema = z.enum([
  "internal",
  "client",
  "server",
  "producer",
  "consumer",
]);

export const telemetrySpanStatusSchema = z.enum(["ok", "error", "unset"]);

export const telemetrySpanEventSchema = z.object({
  name: z.string().min(1),
  timestamp: z.number().int().nonnegative(),
  attributes: z.record(z.unknown()).optional(),
});

export const telemetrySpanSchema = z.object({
  traceId: z.string().min(1),
  spanId: z.string().min(1),
  parentSpanId: z.string().optional(),
  name: z.string().min(1),
  kind: telemetrySpanKindSchema,
  startTime: z.number().int().nonnegative(),
  endTime: z.number().int().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  status: telemetrySpanStatusSchema,
  errorMessage: z.string().optional(),
  attributes: z.record(z.unknown()),
  events: z.array(telemetrySpanEventSchema),
});

export const telemetryTraceSchema = z.object({
  traceId: z.string().min(1),
  rootSpanName: z.string().min(1),
  startTime: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  spanCount: z.number().int().nonnegative(),
  hasErrors: z.boolean(),
  spans: z.array(telemetrySpanSchema),
});

export const realtimeDeliveryMetricsSchema = z.object({
  avgLatencyMs: z.number().nonnegative(),
  p95LatencyMs: z.number().nonnegative(),
  messageCount: z.number().int().nonnegative(),
  errorCount: z.number().int().nonnegative(),
  wsRttMs: z.number().nonnegative(),
  queueDepth: z.number().int().nonnegative(),
});

export const agentExecutionMetricsSchema = z.object({
  activeRuns: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),
  toolCallsCount: z.number().int().nonnegative(),
  toolErrorCount: z.number().int().nonnegative(),
  avgStepDurationMs: z.number().nonnegative(),
});

export const desktopCrashMetricsSchema = z.object({
  totalCrashes: z.number().int().nonnegative(),
  unhandledExceptions: z.number().int().nonnegative(),
  activeSessionUptimeSec: z.number().int().nonnegative(),
  memoryUsageMb: z.number().nonnegative(),
  lastCrashTimestamp: z.number().int().nonnegative().optional(),
});

export const telemetryMetricsSummarySchema = z.object({
  delivery: realtimeDeliveryMetricsSchema,
  agent: agentExecutionMetricsSchema,
  stability: desktopCrashMetricsSchema,
  timestamp: z.number().int().nonnegative(),
});

const telemetryListTracesRequest = z.object({
  limit: z.number().int().min(1).max(500).default(50).optional(),
  offset: z.number().int().min(0).default(0).optional(),
  minDurationMs: z.number().nonnegative().optional(),
  hasErrors: z.boolean().optional(),
  query: z.string().optional(),
});
const telemetryListTracesResponse = z.object({
  traces: z.array(telemetryTraceSchema),
  totalCount: z.number().int().nonnegative(),
});

const telemetryGetTraceRequest = z.object({
  traceId: z.string().min(1),
});
const telemetryGetTraceResponse = z.object({
  trace: telemetryTraceSchema.nullable(),
});

const telemetryGetMetricsSummaryRequest = z.object({}).optional();
const telemetryGetMetricsSummaryResponse = z.object({
  metrics: telemetryMetricsSummarySchema,
});

const telemetryExportTracesRequest = z.object({
  format: z.enum(["json", "otlp"]),
  traceId: z.string().optional(),
});
const telemetryExportTracesResponse = z.object({
  data: z.string(),
  mimeType: z.string(),
  filename: z.string(),
});

export type TelemetrySpanKind = z.infer<typeof telemetrySpanKindSchema>;
export type TelemetrySpanStatus = z.infer<typeof telemetrySpanStatusSchema>;
export type TelemetrySpanEvent = z.infer<typeof telemetrySpanEventSchema>;
export type TelemetrySpan = z.infer<typeof telemetrySpanSchema>;
export type TelemetryTrace = z.infer<typeof telemetryTraceSchema>;
export type RealtimeDeliveryMetrics = z.infer<typeof realtimeDeliveryMetricsSchema>;
export type AgentExecutionMetrics = z.infer<typeof agentExecutionMetricsSchema>;
export type DesktopCrashMetrics = z.infer<typeof desktopCrashMetricsSchema>;
export type TelemetryMetricsSummary = z.infer<typeof telemetryMetricsSummarySchema>;

// Section 66: PERFORMANCE — P1 (TASK-PERF-001..TASK-PERF-009)
export const benchmarkIdSchema = z.enum([
  "TASK-PERF-001", // Startup benchmark
  "TASK-PERF-002", // Workspace open benchmark
  "TASK-PERF-003", // Large tree benchmark
  "TASK-PERF-004", // Monaco benchmark
  "TASK-PERF-005", // xterm benchmark
  "TASK-PERF-006", // Agent event throughput benchmark
  "TASK-PERF-007", // WebSocket event benchmark
  "TASK-PERF-008", // Memory soak test
  "TASK-PERF-009", // 8-hour desktop session test
]);

export const benchmarkResultSchema = z.object({
  id: benchmarkIdSchema,
  name: z.string().min(1),
  target: z.string().min(1),
  durationMs: z.number().nonnegative(),
  p50Ms: z.number().nonnegative().optional(),
  p95Ms: z.number().nonnegative().optional(),
  p99Ms: z.number().nonnegative().optional(),
  operationsPerSec: z.number().nonnegative().optional(),
  memoryDeltaMb: z.number().optional(),
  iterations: z.number().int().positive(),
  passed: z.boolean(),
  details: z.string().optional(),
});

export const benchmarkReportSchema = z.object({
  timestamp: z.number().int().nonnegative(),
  totalDurationMs: z.number().nonnegative(),
  passedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  results: z.array(benchmarkResultSchema),
});

const performanceRunBenchmarksRequest = z
  .object({
    benchmarkIds: z.array(benchmarkIdSchema).optional(),
    quickMode: z.boolean().optional(),
  })
  .optional();

const performanceRunBenchmarksResponse = z.object({
  report: benchmarkReportSchema,
});

const performanceGetReportRequest = z.object({}).optional();

const performanceGetReportResponse = z.object({
  report: benchmarkReportSchema.nullable(),
});

export type BenchmarkId = z.infer<typeof benchmarkIdSchema>;
export type BenchmarkResult = z.infer<typeof benchmarkResultSchema>;
export type BenchmarkReport = z.infer<typeof benchmarkReportSchema>;

// Section 67: LARGE REPOSITORIES — P1 (TASK-LARGEREPO-001..TASK-LARGEREPO-007)
export const workspaceListDirectoryLazyRequest = z.object({
  workspaceId: z.string().min(1),
  relativePath: relativePathField.default(""),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
});
export const workspaceListDirectoryLazyResponse = z.object({
  entries: z.array(dirEntrySchema),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});

export const memoryLimitConfigSchema = z.object({
  maxCachedFiles: z.number().int().positive(),
  maxCachedCommits: z.number().int().positive(),
  maxSearchIndexNodes: z.number().int().positive(),
  maxHeapLimitMb: z.number().positive(),
});

export const memoryLimitStatusSchema = z.object({
  config: memoryLimitConfigSchema,
  currentHeapUsageMb: z.number().nonnegative(),
  cachedFilesCount: z.number().int().nonnegative(),
  cachedCommitsCount: z.number().int().nonnegative(),
  searchIndexNodesCount: z.number().int().nonnegative(),
  isPressureActive: z.boolean(),
});

const workspaceGetMemoryLimitsRequest = z.object({}).optional();
const workspaceGetMemoryLimitsResponse = z.object({
  status: memoryLimitStatusSchema,
});

const workspaceConfigureMemoryLimitsRequest = z.object({
  maxCachedFiles: z.number().int().positive().optional(),
  maxCachedCommits: z.number().int().positive().optional(),
  maxSearchIndexNodes: z.number().int().positive().optional(),
  maxHeapLimitMb: z.number().positive().optional(),
});
const workspaceConfigureMemoryLimitsResponse = z.object({
  status: memoryLimitStatusSchema,
});

export const searchIndexingStatusSchema = z.object({
  isIndexing: z.boolean(),
  totalQueued: z.number().int().nonnegative(),
  highPriorityQueued: z.number().int().nonnegative(),
  mediumPriorityQueued: z.number().int().nonnegative(),
  lowPriorityQueued: z.number().int().nonnegative(),
  totalIndexed: z.number().int().nonnegative(),
  ignoredFilesCount: z.number().int().nonnegative(),
  activeFile: z.string().optional(),
});

const searchGetIndexingStatusRequest = z
  .object({
    workspaceId: z.string().min(1).optional(),
  })
  .optional();
const searchGetIndexingStatusResponse = z.object({
  status: searchIndexingStatusSchema,
});

export const gitCommitSchema = z.object({
  sha: z.string().min(1),
  author: z.string(),
  email: z.string().optional(),
  date: z.string(),
  message: z.string(),
});

const gitGetLogRequest = z.object({
  workspaceId: z.string().min(1),
  skip: z.number().int().nonnegative().optional(),
  maxCount: z.number().int().positive().optional(),
  path: z.string().optional(),
});
const gitGetLogResponse = z.object({
  commits: z.array(gitCommitSchema),
  totalCount: z.number().int().nonnegative().optional(),
  hasMore: z.boolean(),
});

export type MemoryLimitConfig = z.infer<typeof memoryLimitConfigSchema>;
export type MemoryLimitStatus = z.infer<typeof memoryLimitStatusSchema>;
export type SearchIndexingStatus = z.infer<typeof searchIndexingStatusSchema>;
export type GitCommit = z.infer<typeof gitCommitSchema>;

// Section 71: DESKTOP WINDOWS — P1 (TASK-WIN-001..TASK-WIN-009)
export const workspaceRevealInExplorerRequest = z.object({
  workspaceId: z.string().min(1),
  relativePath: relativePathField.default(""),
});
export const workspaceRevealInExplorerResponse = z.object({
  revealed: z.boolean(),
});

export const windowSetTaskbarProgressRequest = z.object({
  progress: z.number().min(-1).max(1),
  mode: z.enum(["none", "normal", "indeterminate", "error", "paused"]).default("normal"),
});
export const windowSetTaskbarProgressResponse = z.object({
  success: z.boolean(),
});

export const windowFlashFrameRequest = z.object({
  flag: z.boolean(),
});
export const windowFlashFrameResponse = z.object({
  success: z.boolean(),
});

export type WorkspaceRevealInExplorerRequest = z.infer<typeof workspaceRevealInExplorerRequest>;
export type WindowSetTaskbarProgressRequest = z.infer<typeof windowSetTaskbarProgressRequest>;
export type WindowFlashFrameRequest = z.infer<typeof windowFlashFrameRequest>;

// Section 72: AUTHORIZATION — P0 (TASK-AUTHZ-001..TASK-AUTHZ-006)
export const userRoleSchema = z.enum([
  "member",
  "developer",
  "reviewer",
  "maintainer",
  "admin",
  "owner",
]);

export const permissionSchema = z.enum([
  // Read permissions (member+)
  "read:workspace",
  "read:files",
  "read:git",
  "read:issues",
  "read:audit",
  // Write & execution (developer+)
  "write:files",
  "write:branches",
  "run:agent",
  "execute:terminal",
  // Review & governance (reviewer+)
  "review:changes",
  "approve:permissions",
  "merge:branches",
  // Maintenance & configuration (maintainer+)
  "manage:toolchain",
  "manage:policies",
  "manage:deployments",
  // Administrative (admin+)
  "manage:members",
  "manage:project_settings",
  "manage:credentials",
  // Ownership (owner only)
  "delete:project",
  "transfer:ownership",
  "manage:billing",
]);

export const membershipStatusSchema = z.enum(["active", "suspended", "invited"]);

export const projectMembershipSchema = z.object({
  userId: z.string().min(1),
  projectId: z.string().min(1),
  orgId: z.string().min(1),
  role: userRoleSchema,
  status: membershipStatusSchema,
  joinedAt: z.number().int().nonnegative(),
});

export const authContextSchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: userRoleSchema,
  isOrgAdmin: z.boolean().default(false),
  deviceTrust: z.enum(["trusted", "unverified", "compromised"]).default("trusted"),
});

export const resourceTypeSchema = z.enum([
  "workspace",
  "file",
  "branch",
  "agent",
  "terminal",
  "secret",
  "policy",
  "deployment",
]);

export const resourceActionSchema = z.enum([
  "read",
  "write",
  "execute",
  "delete",
  "approve",
  "admin",
]);

export const authzCheckPermissionRequest = z.object({
  userId: z.string().min(1),
  projectId: z.string().min(1),
  permission: permissionSchema,
});
export const authzCheckPermissionResponse = z.object({
  allowed: z.boolean(),
  role: userRoleSchema.optional(),
  reason: z.string(),
});

export const authzListMembershipsRequest = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1).optional(),
});
export const authzListMembershipsResponse = z.object({
  memberships: z.array(projectMembershipSchema),
});

export const authzCheckResourceAccessRequest = z.object({
  userId: z.string().min(1),
  projectId: z.string().min(1),
  resourceType: resourceTypeSchema,
  resourceId: z.string().min(1),
  action: resourceActionSchema,
});
export const authzCheckResourceAccessResponse = z.object({
  allowed: z.boolean(),
  reason: z.string(),
  isProtected: z.boolean(),
});

export type UserRole = z.infer<typeof userRoleSchema>;
export type Permission = z.infer<typeof permissionSchema>;
export type MembershipStatus = z.infer<typeof membershipStatusSchema>;
export type ProjectMembership = z.infer<typeof projectMembershipSchema>;
export type AuthContext = z.infer<typeof authContextSchema>;
export type ResourceType = z.infer<typeof resourceTypeSchema>;
export type ResourceAction = z.infer<typeof resourceActionSchema>;
export type AuthzCheckPermissionRequest = z.infer<typeof authzCheckPermissionRequest>;
export type AuthzCheckPermissionResponse = z.infer<typeof authzCheckPermissionResponse>;
export type AuthzListMembershipsRequest = z.infer<typeof authzListMembershipsRequest>;
export type AuthzListMembershipsResponse = z.infer<typeof authzListMembershipsResponse>;
export type AuthzCheckResourceAccessRequest = z.infer<typeof authzCheckResourceAccessRequest>;
export type AuthzCheckResourceAccessResponse = z.infer<typeof authzCheckResourceAccessResponse>;

// Section 73: ENTERPRISE — PHASE 9 (TASK-ENT-001..TASK-ENT-011)
export const enterpriseTierSchema = z.enum(["team", "business", "enterprise"]);

export const approvedModelPolicySchema = z.object({
  allowedProviders: z.array(z.string()).default(["anthropic", "openai", "google", "ollama"]),
  allowedModels: z.array(z.string()).default(["*"]),
  blockUnapproved: z.boolean().default(true),
  requireLocalForConfidential: z.boolean().default(false),
  maxContextTokens: z.number().int().positive().default(200000),
});

export const approvedToolPolicySchema = z.object({
  allowedMcpServers: z.array(z.string()).default(["*"]),
  blockedShellCommands: z.array(z.string()).default(["rm -rf /", "mkfs", "dd", "format"]),
  autoApproveSafeTools: z.boolean().default(true),
});

export const deploymentPolicySchema = z.object({
  requireApprovalForProduction: z.boolean().default(true),
  minReviewers: z.number().int().min(0).default(1),
  allowedBranches: z.array(z.string()).default(["main", "release/*"]),
});

export const agentConcurrencyPolicySchema = z.object({
  maxConcurrentAgentsPerUser: z.number().int().positive().default(5),
  maxConcurrentAgentsPerOrg: z.number().int().positive().default(20),
  queueTimeoutMs: z.number().int().positive().default(60000),
});

export const dataGovernanceSettingsSchema = z.object({
  auditLogRetentionDays: z.number().int().positive().default(90),
  telemetryDisabled: z.boolean().default(false),
  enforceSecretMasking: z.boolean().default(true),
});

/** Organization override for desktop updates (docs/deployment.md #99). */
export const updatePolicySchema = z.object({
  enforcedMode: z.enum(["automatic", "ask", "manual"]).optional(),
  allowedChannels: z.array(z.enum(["stable", "beta", "nightly"])).min(1).optional(),
});

export const enterprisePolicySettingsSchema = z.object({
  updatePolicy: updatePolicySchema.optional(),
  approvedModels: approvedModelPolicySchema,
  approvedTools: approvedToolPolicySchema,
  deploymentPolicy: deploymentPolicySchema,
  concurrencyPolicy: agentConcurrencyPolicySchema,
  dataGovernance: dataGovernanceSettingsSchema,
});

export const organizationSchema = z.object({
  orgId: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  domain: z.string().min(1),
  tier: enterpriseTierSchema,
  settings: enterprisePolicySettingsSchema,
  createdAt: z.number().int().nonnegative(),
});

export const teamMemberSchema = z.object({
  userId: z.string().min(1),
  role: z.enum(["member", "lead", "admin"]),
  joinedAt: z.number().int().nonnegative(),
});

export const teamSchema = z.object({
  teamId: z.string().min(1),
  orgId: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  description: z.string().default(""),
  members: z.array(teamMemberSchema).default([]),
  projectIds: z.array(z.string()).default([]),
});

export const oidcConfigSchema = z.object({
  issuerUrl: z.string().url(),
  clientId: z.string().min(1),
  clientSecret: z.string().optional(),
  scopes: z.array(z.string()).default(["openid", "profile", "email"]),
});

export const samlConfigSchema = z.object({
  entryPoint: z.string().url(),
  issuer: z.string().min(1),
  cert: z.string().min(1),
  callbackUrl: z.string().url(),
});

export const enterpriseSsoConfigSchema = z.object({
  providerType: z.enum(["none", "oidc", "saml"]).default("none"),
  enforceSso: z.boolean().default(false),
  allowedDomains: z.array(z.string()).default([]),
  oidc: oidcConfigSchema.optional(),
  saml: samlConfigSchema.optional(),
});

export const scimUserSchema = z.object({
  id: z.string().min(1),
  userName: z.string().min(1),
  displayName: z.string().min(1),
  emails: z.array(z.object({ value: z.string().email(), primary: z.boolean() })),
  active: z.boolean(),
  roles: z.array(z.string()).default([]),
  groups: z.array(z.string()).default([]),
});

export const scimGroupSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  members: z.array(z.object({ value: z.string(), display: z.string().optional() })),
});

export const enterpriseGetOrgRequest = z.object({
  orgId: z.string().min(1),
});
export const enterpriseGetOrgResponse = z.object({
  organization: organizationSchema.nullable(),
});

export const enterpriseUpdatePolicyRequest = z.object({
  orgId: z.string().min(1),
  settings: enterprisePolicySettingsSchema.partial(),
});
export const enterpriseUpdatePolicyResponse = z.object({
  success: z.boolean(),
  settings: enterprisePolicySettingsSchema,
});

export const enterpriseListTeamsRequest = z.object({
  orgId: z.string().min(1),
});
export const enterpriseListTeamsResponse = z.object({
  teams: z.array(teamSchema),
});

export const enterpriseGetSsoConfigRequest = z.object({
  orgId: z.string().min(1),
});
export const enterpriseGetSsoConfigResponse = z.object({
  ssoConfig: enterpriseSsoConfigSchema,
});

export const enterpriseUpdateSsoConfigRequest = z.object({
  orgId: z.string().min(1),
  ssoConfig: enterpriseSsoConfigSchema,
});
export const enterpriseUpdateSsoConfigResponse = z.object({
  success: z.boolean(),
});

export const enterpriseScimSyncRequest = z.object({
  orgId: z.string().min(1),
  resourceType: z.enum(["Users", "Groups"]),
  action: z.enum(["create", "update", "delete", "get"]),
  resourceId: z.string().optional(),
  payload: z.record(z.unknown()).optional(),
});
export const enterpriseScimSyncResponse = z.object({
  statusCode: z.number().int(),
  result: z.record(z.unknown()).optional(),
  error: z.string().optional(),
});

export type EnterpriseTier = z.infer<typeof enterpriseTierSchema>;
export type ApprovedModelPolicy = z.infer<typeof approvedModelPolicySchema>;
export type ApprovedToolPolicy = z.infer<typeof approvedToolPolicySchema>;
export type DeploymentPolicy = z.infer<typeof deploymentPolicySchema>;
export type AgentConcurrencyPolicy = z.infer<typeof agentConcurrencyPolicySchema>;
export type DataGovernanceSettings = z.infer<typeof dataGovernanceSettingsSchema>;
export type EnterprisePolicySettings = z.infer<typeof enterprisePolicySettingsSchema>;
export type Organization = z.infer<typeof organizationSchema>;
export type TeamMember = z.infer<typeof teamMemberSchema>;
export type Team = z.infer<typeof teamSchema>;
export type OidcConfig = z.infer<typeof oidcConfigSchema>;
export type SamlConfig = z.infer<typeof samlConfigSchema>;
export type EnterpriseSsoConfig = z.infer<typeof enterpriseSsoConfigSchema>;
export type ScimUser = z.infer<typeof scimUserSchema>;
export type ScimGroup = z.infer<typeof scimGroupSchema>;
export type EnterpriseGetOrgRequest = z.infer<typeof enterpriseGetOrgRequest>;
export type EnterpriseGetOrgResponse = z.infer<typeof enterpriseGetOrgResponse>;
export type EnterpriseUpdatePolicyRequest = z.infer<typeof enterpriseUpdatePolicyRequest>;
export type EnterpriseUpdatePolicyResponse = z.infer<typeof enterpriseUpdatePolicyResponse>;
export type EnterpriseListTeamsRequest = z.infer<typeof enterpriseListTeamsRequest>;
export type EnterpriseListTeamsResponse = z.infer<typeof enterpriseListTeamsResponse>;
export type EnterpriseGetSsoConfigRequest = z.infer<typeof enterpriseGetSsoConfigRequest>;
export type EnterpriseGetSsoConfigResponse = z.infer<typeof enterpriseGetSsoConfigResponse>;
export type EnterpriseUpdateSsoConfigRequest = z.infer<typeof enterpriseUpdateSsoConfigRequest>;
export type EnterpriseUpdateSsoConfigResponse = z.infer<typeof enterpriseUpdateSsoConfigResponse>;
export type EnterpriseScimSyncRequest = z.infer<typeof enterpriseScimSyncRequest>;
export type EnterpriseScimSyncResponse = z.infer<typeof enterpriseScimSyncResponse>;

// Section 74: USAGE / COST — P2 (TASK-COST-001..TASK-COST-007)
export const budgetScopeSchema = z.enum(["project", "team", "run"]);
export const budgetPeriodSchema = z.enum(["monthly", "total"]);

export const usageRecordSchema = z.object({
  recordId: z.string().min(1),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  agentRole: z.string().default("assistant"),
  projectId: z.string().min(1),
  teamId: z.string().default("team-default"),
  orgId: z.string().default("org-default"),
  model: z.string().min(1),
  provider: z.string().min(1),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative(),
  timestamp: z.number().int().nonnegative(),
});

export const usageSummarySchema = z.object({
  totalRuns: z.number().int().nonnegative(),
  totalPromptTokens: z.number().int().nonnegative(),
  totalCompletionTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
  totalDurationMs: z.number().int().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  byModel: z.record(
    z.object({
      runs: z.number().int().nonnegative(),
      tokens: z.number().int().nonnegative(),
      costUsd: z.number().nonnegative(),
    }),
  ),
  byAgent: z.record(
    z.object({
      runs: z.number().int().nonnegative(),
      tokens: z.number().int().nonnegative(),
      costUsd: z.number().nonnegative(),
    }),
  ),
});

export const budgetLimitSchema = z.object({
  budgetId: z.string().min(1),
  scope: budgetScopeSchema,
  scopeId: z.string().min(1),
  maxCostUsd: z.number().positive(),
  maxTokens: z.number().int().positive().default(10000000),
  warningThresholdPercent: z.number().min(1).max(100).default(80),
  currentCostUsd: z.number().nonnegative().default(0),
  currentTokens: z.number().int().nonnegative().default(0),
  period: budgetPeriodSchema.default("monthly"),
});

export const costWarningEventSchema = z.object({
  scope: budgetScopeSchema,
  scopeId: z.string().min(1),
  currentCostUsd: z.number().nonnegative(),
  limitUsd: z.number().positive(),
  percentUsed: z.number().nonnegative(),
  message: z.string().min(1),
  isExceeded: z.boolean(),
});

export const costRecordUsageRequest = z.object({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  agentRole: z.string().optional(),
  projectId: z.string().min(1),
  teamId: z.string().optional(),
  orgId: z.string().optional(),
  model: z.string().min(1),
  provider: z.string().min(1),
  promptTokens: z.number().int().nonnegative(),
  completionTokens: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  estimatedCostUsd: z.number().nonnegative().optional(),
});
export const costRecordUsageResponse = z.object({
  record: usageRecordSchema,
  warning: costWarningEventSchema.nullable().optional(),
});

export const costGetUsageSummaryRequest = z.object({
  projectId: z.string().optional(),
  teamId: z.string().optional(),
  orgId: z.string().optional(),
  agentId: z.string().optional(),
});
export const costGetUsageSummaryResponse = z.object({
  summary: usageSummarySchema,
});

export const costSetBudgetRequest = z.object({
  scope: budgetScopeSchema,
  scopeId: z.string().min(1),
  maxCostUsd: z.number().positive(),
  maxTokens: z.number().int().positive().optional(),
  warningThresholdPercent: z.number().min(1).max(100).optional(),
  period: budgetPeriodSchema.optional(),
});
export const costSetBudgetResponse = z.object({
  budget: budgetLimitSchema,
});

export const costGetBudgetRequest = z.object({
  scope: budgetScopeSchema,
  scopeId: z.string().min(1),
});
export const costGetBudgetResponse = z.object({
  budget: budgetLimitSchema.nullable(),
});

export const costCheckRunBudgetRequest = z.object({
  projectId: z.string().min(1),
  teamId: z.string().optional(),
  estimatedCostUsd: z.number().nonnegative().optional(),
  estimatedTokens: z.number().int().nonnegative().optional(),
});
export const costCheckRunBudgetResponse = z.object({
  allowed: z.boolean(),
  reason: z.string().optional(),
  warning: costWarningEventSchema.nullable().optional(),
});

export type BudgetScope = z.infer<typeof budgetScopeSchema>;
export type BudgetPeriod = z.infer<typeof budgetPeriodSchema>;
export type UsageRecord = z.infer<typeof usageRecordSchema>;
export type UsageSummary = z.infer<typeof usageSummarySchema>;
export type BudgetLimit = z.infer<typeof budgetLimitSchema>;
export type CostWarningEvent = z.infer<typeof costWarningEventSchema>;
export type CostRecordUsageRequest = z.infer<typeof costRecordUsageRequest>;
export type CostRecordUsageResponse = z.infer<typeof costRecordUsageResponse>;
export type CostGetUsageSummaryRequest = z.infer<typeof costGetUsageSummaryRequest>;
export type CostGetUsageSummaryResponse = z.infer<typeof costGetUsageSummaryResponse>;
export type CostSetBudgetRequest = z.infer<typeof costSetBudgetRequest>;
export type CostSetBudgetResponse = z.infer<typeof costSetBudgetResponse>;
export type CostGetBudgetRequest = z.infer<typeof costGetBudgetRequest>;
export type CostGetBudgetResponse = z.infer<typeof costGetBudgetResponse>;
export type CostCheckRunBudgetRequest = z.infer<typeof costCheckRunBudgetRequest>;
export type CostCheckRunBudgetResponse = z.infer<typeof costCheckRunBudgetResponse>;

// Section 75: API PLATFORM — PHASE 10 (TASK-PLATFORM-001..TASK-PLATFORM-007)
export const platformProjectSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  description: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
});

export const platformTaskStatusSchema = z.enum(["todo", "in_progress", "completed", "failed", "blocked"]);

export const platformTaskSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  status: platformTaskStatusSchema,
  assignedAgentId: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const platformAgentStatusSchema = z.enum(["idle", "busy", "offline"]);

export const platformAgentSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  model: z.string().min(1),
  capabilities: z.array(z.string()),
  status: platformAgentStatusSchema,
});

export const platformRunStatusSchema = z.enum(["running", "completed", "failed", "cancelled"]);

export const platformRunSchema = z.object({
  id: z.string().min(1),
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  status: platformRunStatusSchema,
  durationMs: z.number().int().nonnegative(),
  tokensUsed: z.number().int().nonnegative(),
  output: z.string().optional(),
  createdAt: z.number().int().nonnegative(),
});

export const platformEventSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  payload: z.record(z.any()),
  timestamp: z.number().int().nonnegative(),
});

export const platformVerificationSchema = z.object({
  verificationId: z.string().min(1),
  projectId: z.string().min(1),
  status: z.enum(["running", "passed", "failed"]),
  passed: z.boolean(),
  diagnosticCount: z.number().int().nonnegative(),
  diagnostics: z.array(z.string()).optional(),
  timestamp: z.number().int().nonnegative(),
});

export const platformApiKeySchema = z.object({
  keyId: z.string().min(1),
  name: z.string().min(1),
  prefix: z.string().min(1),
  scopes: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().optional(),
  isActive: z.boolean(),
});

export const platformWebhookSchema = z.object({
  webhookId: z.string().min(1),
  url: z.string().url(),
  events: z.array(z.string()),
  secret: z.string(),
  isActive: z.boolean(),
  createdAt: z.number().int().nonnegative(),
});

export const platformListProjectsRequest = z.object({});
export const platformListProjectsResponse = z.object({ projects: z.array(platformProjectSchema) });

export const platformGetProjectRequest = z.object({ id: z.string().min(1) });
export const platformGetProjectResponse = z.object({ project: platformProjectSchema.nullable() });

export const platformCreateProjectRequest = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  description: z.string().optional(),
});
export const platformCreateProjectResponse = z.object({ project: platformProjectSchema });

export const platformListTasksRequest = z.object({ projectId: z.string().optional() });
export const platformListTasksResponse = z.object({ tasks: z.array(platformTaskSchema) });

export const platformGetTaskRequest = z.object({ id: z.string().min(1) });
export const platformGetTaskResponse = z.object({ task: platformTaskSchema.nullable() });

export const platformCreateTaskRequest = z.object({
  projectId: z.string().min(1),
  title: z.string().min(1),
  description: z.string().optional(),
  assignedAgentId: z.string().optional(),
});
export const platformCreateTaskResponse = z.object({ task: platformTaskSchema });

export const platformUpdateTaskRequest = z.object({
  id: z.string().min(1),
  status: platformTaskStatusSchema.optional(),
  assignedAgentId: z.string().optional(),
});
export const platformUpdateTaskResponse = z.object({ task: platformTaskSchema });

export const platformListAgentsRequest = z.object({});
export const platformListAgentsResponse = z.object({ agents: z.array(platformAgentSchema) });

export const platformGetAgentRequest = z.object({ id: z.string().min(1) });
export const platformGetAgentResponse = z.object({ agent: platformAgentSchema.nullable() });

export const platformRegisterAgentRequest = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  role: z.string().min(1),
  model: z.string().min(1),
  capabilities: z.array(z.string()).optional(),
});
export const platformRegisterAgentResponse = z.object({ agent: platformAgentSchema });

export const platformTriggerRunRequest = z.object({
  taskId: z.string().min(1),
  agentId: z.string().min(1),
});
export const platformTriggerRunResponse = z.object({ run: platformRunSchema });

export const platformGetRunRequest = z.object({ id: z.string().min(1) });
export const platformGetRunResponse = z.object({ run: platformRunSchema.nullable() });

export const platformListRunsRequest = z.object({
  taskId: z.string().optional(),
  agentId: z.string().optional(),
});
export const platformListRunsResponse = z.object({ runs: z.array(platformRunSchema) });

export const platformCancelRunRequest = z.object({ id: z.string().min(1) });
export const platformCancelRunResponse = z.object({ run: platformRunSchema });

export const platformPublishEventRequest = z.object({
  eventType: z.string().min(1),
  payload: z.record(z.any()),
});
export const platformPublishEventResponse = z.object({ event: platformEventSchema });

export const platformGetEventsRequest = z.object({
  eventType: z.string().optional(),
  limit: z.number().int().positive().optional(),
});
export const platformGetEventsResponse = z.object({ events: z.array(platformEventSchema) });

export const platformTriggerVerificationRequest = z.object({ projectId: z.string().min(1) });
export const platformTriggerVerificationResponse = z.object({ verification: platformVerificationSchema });

export const platformGetVerificationRequest = z.object({ verificationId: z.string().min(1) });
export const platformGetVerificationResponse = z.object({ verification: platformVerificationSchema.nullable() });

export const platformCreateApiKeyRequest = z.object({
  name: z.string().min(1),
  scopes: z.array(z.string()).optional(),
});
export const platformCreateApiKeyResponse = z.object({
  apiKey: platformApiKeySchema,
  rawToken: z.string().min(1),
});

export const platformListApiKeysRequest = z.object({});
export const platformListApiKeysResponse = z.object({ apiKeys: z.array(platformApiKeySchema) });

export const platformRevokeApiKeyRequest = z.object({ keyId: z.string().min(1) });
export const platformRevokeApiKeyResponse = z.object({ success: z.boolean() });

export const platformRegisterWebhookRequest = z.object({
  url: z.string().url(),
  events: z.array(z.string()).min(1),
  secret: z.string().optional(),
});
export const platformRegisterWebhookResponse = z.object({ webhook: platformWebhookSchema });

export const platformListWebhooksRequest = z.object({});
export const platformListWebhooksResponse = z.object({ webhooks: z.array(platformWebhookSchema) });

export const platformTriggerWebhookRequest = z.object({
  webhookId: z.string().min(1),
  eventType: z.string().min(1),
  payload: z.record(z.any()),
});
export const platformTriggerWebhookResponse = z.object({
  delivered: z.boolean(),
  statusCode: z.number().int(),
});

export type PlatformProject = z.infer<typeof platformProjectSchema>;
export type PlatformTaskStatus = z.infer<typeof platformTaskStatusSchema>;
export type PlatformTask = z.infer<typeof platformTaskSchema>;
export type PlatformAgentStatus = z.infer<typeof platformAgentStatusSchema>;
export type PlatformAgent = z.infer<typeof platformAgentSchema>;
export type PlatformRunStatus = z.infer<typeof platformRunStatusSchema>;
export type PlatformRun = z.infer<typeof platformRunSchema>;
export type PlatformEvent = z.infer<typeof platformEventSchema>;
export type PlatformVerification = z.infer<typeof platformVerificationSchema>;
export type PlatformApiKey = z.infer<typeof platformApiKeySchema>;
export type PlatformWebhook = z.infer<typeof platformWebhookSchema>;

export type PlatformListProjectsRequest = z.infer<typeof platformListProjectsRequest>;
export type PlatformListProjectsResponse = z.infer<typeof platformListProjectsResponse>;
export type PlatformGetProjectRequest = z.infer<typeof platformGetProjectRequest>;
export type PlatformGetProjectResponse = z.infer<typeof platformGetProjectResponse>;
export type PlatformCreateProjectRequest = z.infer<typeof platformCreateProjectRequest>;
export type PlatformCreateProjectResponse = z.infer<typeof platformCreateProjectResponse>;
export type PlatformListTasksRequest = z.infer<typeof platformListTasksRequest>;
export type PlatformListTasksResponse = z.infer<typeof platformListTasksResponse>;
export type PlatformGetTaskRequest = z.infer<typeof platformGetTaskRequest>;
export type PlatformGetTaskResponse = z.infer<typeof platformGetTaskResponse>;
export type PlatformCreateTaskRequest = z.infer<typeof platformCreateTaskRequest>;
export type PlatformCreateTaskResponse = z.infer<typeof platformCreateTaskResponse>;
export type PlatformUpdateTaskRequest = z.infer<typeof platformUpdateTaskRequest>;
export type PlatformUpdateTaskResponse = z.infer<typeof platformUpdateTaskResponse>;
export type PlatformListAgentsRequest = z.infer<typeof platformListAgentsRequest>;
export type PlatformListAgentsResponse = z.infer<typeof platformListAgentsResponse>;
export type PlatformGetAgentRequest = z.infer<typeof platformGetAgentRequest>;
export type PlatformGetAgentResponse = z.infer<typeof platformGetAgentResponse>;
export type PlatformRegisterAgentRequest = z.infer<typeof platformRegisterAgentRequest>;
export type PlatformRegisterAgentResponse = z.infer<typeof platformRegisterAgentResponse>;
export type PlatformTriggerRunRequest = z.infer<typeof platformTriggerRunRequest>;
export type PlatformTriggerRunResponse = z.infer<typeof platformTriggerRunResponse>;
export type PlatformGetRunRequest = z.infer<typeof platformGetRunRequest>;
export type PlatformGetRunResponse = z.infer<typeof platformGetRunResponse>;
export type PlatformListRunsRequest = z.infer<typeof platformListRunsRequest>;
export type PlatformListRunsResponse = z.infer<typeof platformListRunsResponse>;
export type PlatformCancelRunRequest = z.infer<typeof platformCancelRunRequest>;
export type PlatformCancelRunResponse = z.infer<typeof platformCancelRunResponse>;
export type PlatformPublishEventRequest = z.infer<typeof platformPublishEventRequest>;
export type PlatformPublishEventResponse = z.infer<typeof platformPublishEventResponse>;
export type PlatformGetEventsRequest = z.infer<typeof platformGetEventsRequest>;
export type PlatformGetEventsResponse = z.infer<typeof platformGetEventsResponse>;
export type PlatformTriggerVerificationRequest = z.infer<typeof platformTriggerVerificationRequest>;
export type PlatformTriggerVerificationResponse = z.infer<typeof platformTriggerVerificationResponse>;
export type PlatformGetVerificationRequest = z.infer<typeof platformGetVerificationRequest>;
export type PlatformGetVerificationResponse = z.infer<typeof platformGetVerificationResponse>;
export type PlatformCreateApiKeyRequest = z.infer<typeof platformCreateApiKeyRequest>;
export type PlatformCreateApiKeyResponse = z.infer<typeof platformCreateApiKeyResponse>;
export type PlatformListApiKeysRequest = z.infer<typeof platformListApiKeysRequest>;
export type PlatformListApiKeysResponse = z.infer<typeof platformListApiKeysResponse>;
export type PlatformRevokeApiKeyRequest = z.infer<typeof platformRevokeApiKeyRequest>;
export type PlatformRevokeApiKeyResponse = z.infer<typeof platformRevokeApiKeyResponse>;
export type PlatformRegisterWebhookRequest = z.infer<typeof platformRegisterWebhookRequest>;
export type PlatformRegisterWebhookResponse = z.infer<typeof platformRegisterWebhookResponse>;
export type PlatformListWebhooksRequest = z.infer<typeof platformListWebhooksRequest>;
export type PlatformListWebhooksResponse = z.infer<typeof platformListWebhooksResponse>;
export type PlatformTriggerWebhookRequest = z.infer<typeof platformTriggerWebhookRequest>;
export type PlatformTriggerWebhookResponse = z.infer<typeof platformTriggerWebhookResponse>;

// Section 78: ECOSYSTEM — P4 (TASK-ECO-001..TASK-ECO-007)
export const ecosystemAgentPermissionSchema = z.object({
  scope: z.string().min(1),
  description: z.string().min(1),
  risk: z.enum(["low", "medium", "high", "critical"]),
});

export const ecosystemAgentManifestSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, "Version must follow semver format (x.y.z)"),
  author: z.string().min(1),
  description: z.string().min(1),
  permissions: z.array(ecosystemAgentPermissionSchema).default([]),
  tags: z.array(z.string()).default([]),
  signature: z.string().optional(),
  publishedAt: z.number().int().nonnegative().optional(),
  isDeprecated: z.boolean().default(false),
  deprecationReason: z.string().optional(),
});

export const ecosystemToolManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().regex(/^\d+\.\d+\.\d+$/, "Version must follow semver format (x.y.z)"),
  author: z.string().min(1),
  description: z.string().min(1),
  permissions: z.array(z.string()).default([]),
  riskTier: z.enum(["low", "medium", "high", "critical"]).default("low"),
  requiresApproval: z.boolean().default(false),
  publishedAt: z.number().int().nonnegative().optional(),
});

export const ecosystemPublishAgentRequest = z.object({ manifest: z.record(z.any()) });
export const ecosystemPublishAgentResponse = z.object({ agent: ecosystemAgentManifestSchema });

export const ecosystemGetAgentRequest = z.object({ id: z.string().min(1), version: z.string().optional() });
export const ecosystemGetAgentResponse = z.object({ agent: ecosystemAgentManifestSchema.nullable() });

export const ecosystemListAgentsRequest = z.object({ tag: z.string().optional(), author: z.string().optional() });
export const ecosystemListAgentsResponse = z.object({ agents: z.array(ecosystemAgentManifestSchema) });

export const ecosystemVerifyAgentRequest = z.object({ manifest: z.record(z.any()) });
export const ecosystemVerifyAgentResponse = z.object({ valid: z.boolean() });

export const ecosystemRevokeAgentRequest = z.object({
  agentId: z.string().min(1),
  revokedVersions: z.union([z.array(z.string()), z.literal("all")]),
  reason: z.string().min(1),
});
export const ecosystemRevokeAgentResponse = z.object({ success: z.boolean() });

export const ecosystemIsAgentRevokedRequest = z.object({ agentId: z.string().min(1), version: z.string().min(1) });
export const ecosystemIsAgentRevokedResponse = z.object({ revoked: z.boolean(), reason: z.string().optional() });

export const ecosystemPublishToolRequest = z.object({ manifest: z.record(z.any()) });
export const ecosystemPublishToolResponse = z.object({ tool: ecosystemToolManifestSchema });

export const ecosystemGetToolRequest = z.object({ name: z.string().min(1), version: z.string().optional() });
export const ecosystemGetToolResponse = z.object({ tool: ecosystemToolManifestSchema.nullable() });

export const ecosystemListToolsRequest = z.object({});
export const ecosystemListToolsResponse = z.object({ tools: z.array(ecosystemToolManifestSchema) });

export const ecosystemReviewExtensionRequest = z.object({
  manifest: z.record(z.any()),
  type: z.enum(["agent", "tool"]),
});
export const ecosystemReviewExtensionResponse = z.object({
  report: z.object({
    extensionId: z.string(),
    extensionType: z.enum(["agent", "tool"]),
    verdict: z.enum(["approved", "flagged", "rejected"]),
    findings: z.array(z.string()),
    riskScore: z.number(),
    evaluatedAt: z.number(),
  }),
});

export type EcosystemAgentPermission = z.infer<typeof ecosystemAgentPermissionSchema>;
export type EcosystemAgentManifest = z.infer<typeof ecosystemAgentManifestSchema>;
export type EcosystemToolManifest = z.infer<typeof ecosystemToolManifestSchema>;
export type EcosystemPublishAgentRequest = z.infer<typeof ecosystemPublishAgentRequest>;
export type EcosystemPublishAgentResponse = z.infer<typeof ecosystemPublishAgentResponse>;
export type EcosystemGetAgentRequest = z.infer<typeof ecosystemGetAgentRequest>;
export type EcosystemGetAgentResponse = z.infer<typeof ecosystemGetAgentResponse>;
export type EcosystemListAgentsRequest = z.infer<typeof ecosystemListAgentsRequest>;
export type EcosystemListAgentsResponse = z.infer<typeof ecosystemListAgentsResponse>;
export type EcosystemVerifyAgentRequest = z.infer<typeof ecosystemVerifyAgentRequest>;
export type EcosystemVerifyAgentResponse = z.infer<typeof ecosystemVerifyAgentResponse>;
export type EcosystemRevokeAgentRequest = z.infer<typeof ecosystemRevokeAgentRequest>;
export type EcosystemRevokeAgentResponse = z.infer<typeof ecosystemRevokeAgentResponse>;
export type EcosystemIsAgentRevokedRequest = z.infer<typeof ecosystemIsAgentRevokedRequest>;
export type EcosystemIsAgentRevokedResponse = z.infer<typeof ecosystemIsAgentRevokedResponse>;
export type EcosystemPublishToolRequest = z.infer<typeof ecosystemPublishToolRequest>;
export type EcosystemPublishToolResponse = z.infer<typeof ecosystemPublishToolResponse>;
export type EcosystemGetToolRequest = z.infer<typeof ecosystemGetToolRequest>;
export type EcosystemGetToolResponse = z.infer<typeof ecosystemGetToolResponse>;
export type EcosystemListToolsRequest = z.infer<typeof ecosystemListToolsRequest>;
export type EcosystemListToolsResponse = z.infer<typeof ecosystemListToolsResponse>;
export type EcosystemReviewExtensionRequest = z.infer<typeof ecosystemReviewExtensionRequest>;
export type EcosystemReviewExtensionResponse = z.infer<typeof ecosystemReviewExtensionResponse>;

// Project Brain schemas (docs/tasks.md #46, TASK-BRAIN-001..008)
export const knowledgeTypeSchema = z.enum([
  "decision",
  "constraint",
  "convention",
  "risk",
  "dependency",
  "architecture",
  "recent_change",
]);

export const brainSourceTypeSchema = z.enum([
  "human",
  "verified",
  "agent",
  "observed",
  "external",
]);

export const memoryStatusSchema = z.enum([
  "active",
  "superseded",
  "deprecated",
  "disputed",
]);

export const brainMemorySchema = z.object({
  memoryId: z.string().min(1),
  projectId: z.string().min(1),
  workspaceId: z.string().min(1),
  knowledgeType: knowledgeTypeSchema,
  title: z.string().min(1),
  content: z.string().min(1),
  reason: z.string().nullable().optional(),
  sourceType: brainSourceTypeSchema,
  sourceId: z.string().nullable().optional(),
  confidence: z.number().min(0).max(1),
  status: memoryStatusSchema,
  supersededBy: z.string().nullable().optional(),
  relatedFiles: z.array(z.string()),
  tags: z.array(z.string()),
  metadata: z.record(z.unknown()),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const contradictionReportSchema = z.object({
  contradictionId: z.string().min(1),
  memoryIdA: z.string().min(1),
  memoryIdB: z.string().min(1),
  titleA: z.string(),
  titleB: z.string(),
  knowledgeType: knowledgeTypeSchema,
  conflictReason: z.string(),
  severity: z.enum(["low", "medium", "high"]),
  detectedAt: z.number().int().nonnegative(),
});

const brainCreateRequest = z.object({
  workspaceId: z.string().min(1),
  knowledgeType: knowledgeTypeSchema,
  title: z.string().min(1),
  content: z.string().min(1),
  reason: z.string().optional(),
  sourceType: brainSourceTypeSchema.optional(),
  sourceId: z.string().optional(),
  confidence: z.number().min(0).max(1).optional(),
  relatedFiles: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional(),
});
const brainCreateResponse = z.object({
  memory: brainMemorySchema,
  potentialContradictions: z.array(contradictionReportSchema),
});

const brainGetRequest = z.object({
  memoryId: z.string().min(1),
});
const brainGetResponse = z.object({
  memory: brainMemorySchema.nullable(),
});

const brainListRequest = z.object({
  workspaceId: z.string().min(1),
  knowledgeType: knowledgeTypeSchema.optional(),
  sourceType: brainSourceTypeSchema.optional(),
  status: memoryStatusSchema.optional(),
  search: z.string().optional(),
});
const brainListResponse = z.object({
  memories: z.array(brainMemorySchema),
});

const brainUpdateRequest = z.object({
  memoryId: z.string().min(1),
  title: z.string().optional(),
  content: z.string().optional(),
  reason: z.string().optional(),
  relatedFiles: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional(),
});
const brainUpdateResponse = z.object({
  memory: brainMemorySchema,
  potentialContradictions: z.array(contradictionReportSchema),
});

const brainSupersedeRequest = z.object({
  oldMemoryId: z.string().min(1),
  title: z.string().min(1),
  content: z.string().min(1),
  reason: z.string().optional(),
  sourceType: brainSourceTypeSchema.optional(),
  sourceId: z.string().optional(),
  relatedFiles: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.unknown()).optional(),
});
const brainSupersedeResponse = z.object({
  supersededMemory: brainMemorySchema,
  newMemory: brainMemorySchema,
});

const brainDeprecateRequest = z.object({
  memoryId: z.string().min(1),
  reason: z.string().optional(),
});
const brainDeprecateResponse = z.object({
  memory: brainMemorySchema,
});

const brainCheckContradictionsRequest = z.object({
  workspaceId: z.string().min(1),
});
const brainCheckContradictionsResponse = z.object({
  contradictions: z.array(contradictionReportSchema),
});

// Change Provenance schemas (docs/tasks.md #47, TASK-PROV-001..006)
export const provenanceActorTypeSchema = z.enum(["user", "agent", "system"]);

export const provenanceTargetTypeSchema = z.enum([
  "file",
  "tool_call",
  "verification",
  "git_revision",
  "memory",
  "policy",
]);

export const provenanceActionSchema = z.enum([
  "create",
  "modify",
  "delete",
  "execute",
  "verify",
  "commit",
  "revert",
]);

export const changeProvenanceSchema = z.object({
  provenanceId: z.string().min(1),
  projectId: z.string().min(1),
  workspaceId: z.string().min(1),
  actorType: provenanceActorTypeSchema,
  actorId: z.string().min(1),
  agentName: z.string().nullable().optional(),
  agentModel: z.string().nullable().optional(),
  runId: z.string().nullable().optional(),
  taskId: z.string().nullable().optional(),
  intentId: z.string().nullable().optional(),
  toolName: z.string().nullable().optional(),
  toolCallId: z.string().nullable().optional(),
  targetType: provenanceTargetTypeSchema,
  targetIdentifier: z.string().min(1),
  action: provenanceActionSchema,
  beforeState: z.string().nullable().optional(),
  afterState: z.string().nullable().optional(),
  verificationRunId: z.string().nullable().optional(),
  verificationStatus: z.string().nullable().optional(),
  gitCommitSha: z.string().nullable().optional(),
  gitBranch: z.string().nullable().optional(),
  metadata: z.record(z.unknown()),
  timestamp: z.number().int().nonnegative(),
});

const provenanceRecordRequest = z.object({
  workspaceId: z.string().min(1),
  actorType: provenanceActorTypeSchema,
  actorId: z.string().min(1),
  agentName: z.string().optional(),
  agentModel: z.string().optional(),
  runId: z.string().optional(),
  taskId: z.string().optional(),
  intentId: z.string().optional(),
  toolName: z.string().optional(),
  toolCallId: z.string().optional(),
  targetType: provenanceTargetTypeSchema,
  targetIdentifier: z.string().min(1),
  action: provenanceActionSchema,
  beforeState: z.string().optional(),
  afterState: z.string().optional(),
  verificationRunId: z.string().optional(),
  verificationStatus: z.string().optional(),
  gitCommitSha: z.string().optional(),
  gitBranch: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});
const provenanceRecordResponse = z.object({
  provenance: changeProvenanceSchema,
});

const provenanceQueryRequest = z.object({
  workspaceId: z.string().min(1),
  targetType: provenanceTargetTypeSchema.optional(),
  targetIdentifier: z.string().optional(),
  actorType: provenanceActorTypeSchema.optional(),
  runId: z.string().optional(),
  taskId: z.string().optional(),
  limit: z.number().int().positive().optional(),
  offset: z.number().int().nonnegative().optional(),
});
const provenanceQueryResponse = z.object({
  items: z.array(changeProvenanceSchema),
  total: z.number().int().nonnegative(),
});

const provenanceGetFileHistoryRequest = z.object({
  workspaceId: z.string().min(1),
  filePath: z.string().min(1),
  limit: z.number().int().positive().optional(),
});
const provenanceGetFileHistoryResponse = z.object({
  history: z.array(changeProvenanceSchema),
});

const provenanceGetByCommitRequest = z.object({
  workspaceId: z.string().min(1),
  commitSha: z.string().min(1),
});
const provenanceGetByCommitResponse = z.object({
  items: z.array(changeProvenanceSchema),
});

const provenanceGetStatsRequest = z.object({
  workspaceId: z.string().min(1),
});
const provenanceGetStatsResponse = z.object({
  totalEvents: z.number().int().nonnegative(),
  userEvents: z.number().int().nonnegative(),
  agentEvents: z.number().int().nonnegative(),
  fileChanges: z.number().int().nonnegative(),
  toolExecutions: z.number().int().nonnegative(),
  verificationEvents: z.number().int().nonnegative(),
  gitEvents: z.number().int().nonnegative(),
});

// Verification schemas
export const verificationStatusSchema = z.enum([
  "unknown",
  "running",
  "passed",
  "failed",
  "stale",
  "blocked",
  "cached",
  /** The check ran out of time: no verdict on the code (never counted as passed). */
  "timed_out",
]);

export const verificationTaskTypeSchema = z.enum([
  "lint",
  "typecheck",
  "test",
  "build",
  "custom",
  "human_review",
]);

// A repository diagnostic parsed from a verification job's raw command
// output (TASK-WORKSPACE-028) — e.g. a `tsc` or ESLint finding. Best-effort:
// derived by pattern-matching known compiler/linter output formats, not a
// real language server.
export const diagnosticSeveritySchema = z.enum(["error", "warning", "hint"]);

export const diagnosticEntrySchema = z.object({
  severity: diagnosticSeveritySchema,
  relativePath: relativePathField,
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  message: z.string(),
  source: z.string(),
});

export const verificationJobSchema = z.object({
  jobId: z.string().min(1),
  workspaceId: z.string().min(1),
  taskType: verificationTaskTypeSchema,
  command: z.string().min(1),
  status: verificationStatusSchema,
  output: z.string(),
  exitCode: z.number().int().nullable(),
  startedAt: z.number().int().nonnegative(),
  endedAt: z.number().int().nonnegative().nullable(),
  diagnostics: z.array(diagnosticEntrySchema),
});

export const verificationGraphNodeSchema = z.object({
  nodeId: z.string().min(1),
  taskType: verificationTaskTypeSchema,
  command: z.string().optional(),
  dependsOn: z.array(z.string()).default([]),
  affectsFiles: z.array(z.string()).optional(),
});

export const verificationEvidenceSchema = z.object({
  evidenceId: z.string().min(1),
  workspaceId: z.string().min(1),
  taskType: verificationTaskTypeSchema,
  reviewerId: z.string().min(1),
  decision: z.enum(["approved", "rejected"]),
  notes: z.string(),
  commitSha: z.string().nullable().optional(),
  metadata: z.record(z.unknown()),
  createdAt: z.number().int().nonnegative(),
});

const verificationRunRequest = z.object({
  workspaceId: z.string().min(1),
  taskType: verificationTaskTypeSchema,
  command: z.string().optional(),
});
const verificationRunResponse = z.object({
  job: verificationJobSchema,
});

const verificationRunGraphRequest = z.object({
  workspaceId: z.string().min(1),
  nodes: z.array(verificationGraphNodeSchema).optional(),
  targetFiles: z.array(z.string()).optional(),
  runParallel: z.boolean().optional(),
});
const verificationRunGraphResponse = z.object({
  jobs: z.array(verificationJobSchema),
  allPassed: z.boolean(),
  cachedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
});

const verificationRecordHumanReviewRequest = z.object({
  workspaceId: z.string().min(1),
  taskType: verificationTaskTypeSchema.optional(),
  reviewerId: z.string().min(1),
  decision: z.enum(["approved", "rejected"]),
  notes: z.string(),
  commitSha: z.string().optional(),
  metadata: z.record(z.unknown()).optional(),
});
const verificationRecordHumanReviewResponse = z.object({
  evidence: verificationEvidenceSchema,
  job: verificationJobSchema,
});

const verificationGetEvidenceRequest = z.object({
  workspaceId: z.string().min(1),
});
const verificationGetEvidenceResponse = z.object({
  evidence: z.array(verificationEvidenceSchema),
});

const verificationGetCacheStatsRequest = z.object({
  workspaceId: z.string().min(1),
});
const verificationGetCacheStatsResponse = z.object({
  hitCount: z.number().int().nonnegative(),
  missCount: z.number().int().nonnegative(),
  totalEntries: z.number().int().nonnegative(),
  savedMs: z.number().int().nonnegative(),
});

const verificationGetLatestRequest = z.object({
  workspaceId: z.string().min(1),
});
const verificationGetLatestResponse = z.object({
  latestJob: verificationJobSchema.nullable(),
});

const verificationListRequest = z.object({
  workspaceId: z.string().min(1),
});
const verificationListResponse = z.object({
  jobs: z.array(verificationJobSchema),
});

// Search and resilience schemas
export const searchMatchSchema = z.object({
  relativePath: z.string(),
  lineNumber: z.number().int().optional(),
  preview: z.string().optional(),
  score: z.number(),
  matchType: z.enum(["path", "content", "symbol"]),
  symbolName: z.string().optional(),
  symbolKind: z.string().optional(),
});

const searchQueryRequest = z.object({
  workspaceId: z.string().min(1),
  query: z.string().min(1),
  type: z.enum(["all", "path", "content", "symbol"]).default("all").optional(),
  maxResults: z.number().int().min(1).max(500).default(50).optional(),
});
const searchQueryResponse = z.object({
  matches: z.array(searchMatchSchema),
});

const workspaceListRecentRequest = z.object({
  maxResults: z.number().int().min(1).max(50).default(10),
});
const workspaceListRecentResponse = z.object({
  recentWorkspaces: z.array(workspaceSummarySchema),
});

const appExportSupportBundleRequest = z.object({
  workspaceId: z.string().optional(),
});
const appExportSupportBundleResponse = z.object({
  bundleJson: z.string(),
  timestamp: z.number().int().nonnegative(),
});

const appGetCrashReportRequest = z.object({});
const appGetCrashReportResponse = z.object({
  hasUncleanExit: z.boolean(),
  lastSession: z
    .object({
      pid: z.number().int().optional(),
      startedAt: z.number().int().optional(),
      lastWorkspaceId: z.string().nullable().optional(),
      safeMode: z.boolean().optional(),
    })
    .nullable(),
});

// Toolchain schemas
export const toolchainItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  isAvailable: z.boolean(),
  path: z.string().optional(),
  version: z.string().optional(),
});

const toolchainDetectRequest = z.object({});
const toolchainDetectResponse = z.object({
  tools: z.array(toolchainItemSchema),
});

// WSL schemas (docs/desktop.md §32-35, docs/tasks.md §28)
export const wslDistroSchema = z.object({
  name: z.string().min(1),
  isDefault: z.boolean(),
  version: z.number().int(),
  state: z.enum(["Running", "Stopped", "Unknown"]),
});

export const wslStatusSchema = z.object({
  isAvailable: z.boolean(),
  defaultDistro: z.string().nullable(),
  distros: z.array(wslDistroSchema),
});

const wslGetStatusRequest = z.object({});
const wslGetStatusResponse = z.object({ status: wslStatusSchema });

const wslListDistrosRequest = z.object({});
const wslListDistrosResponse = z.object({ distros: z.array(wslDistroSchema) });

// ---------------------------------------------------------------------------
// Model gateway settings (docs/agent-system.md #48-#49, docs/techstack.md #30)
// ---------------------------------------------------------------------------
/**
 * `auto` (the default; model `auto`) picks a concrete provider and model for each run from the
 * keys that are set, the task and model health, and falls back to the offline mock (saying so)
 * when none is set. `anthropic` is the production provider. `groq`, `openrouter` (free `:free`
 * models only), `nvidia` and `ollama` (this computer) are free OpenAI-compatible presets.
 */
export const modelProviderIdSchema = z.enum(["auto", "mock", "anthropic", "groq", "openrouter", "nvidia", "ollama"]);
/** Providers whose API key the user enters (Ollama needs none). */
export const modelKeyProviderIdSchema = z.enum(["anthropic", "groq", "openrouter", "nvidia"]);
export const modelEffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const modelSettingsSchema = z.object({
  provider: modelProviderIdSchema,
  model: z.string().min(1),
  effort: modelEffortSchema,
  refusalFallback: z.boolean(),
  maxTurns: z.number().int().min(1).max(100),
});

export const modelCatalogEntrySchema = z.object({
  id: z.string().min(1),
  provider: modelProviderIdSchema,
  displayName: z.string().min(1),
  description: z.string(),
  recommended: z.boolean(),
});

export const modelProviderStatusSchema = z.object({
  id: modelProviderIdSchema,
  displayName: z.string().min(1),
  requiresApiKey: z.boolean(),
  configured: z.boolean(),
  /** Last four characters of the stored key, never the key itself. */
  keyHint: z.string().nullable(),
  keySource: z.enum(["secret-store", "environment", "none"]),
});

/** One agent's own provider and model; its runs use it instead of the global setting. */
export const agentModelSchema = z.object({
  provider: modelProviderIdSchema,
  model: z.string().min(1).max(200),
});

const modelGetSettingsRequest = z.object({}).optional();
const modelGetSettingsResponse = z.object({
  settings: modelSettingsSchema,
  providers: z.array(modelProviderStatusSchema),
  catalog: z.array(modelCatalogEntrySchema),
  /** Agent id -> that agent's own model (agents not listed use `settings`). */
  agentModels: z.record(agentModelSchema),
});

/** Gives an agent its own provider and model, or (both null) back to the global setting. */
const modelSetAgentModelRequest = z
  .object({
    agentId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
    provider: modelProviderIdSchema.nullable(),
    model: z.string().min(1).max(200).nullable(),
  })
  .refine((r) => (r.provider === null) === (r.model === null), { message: "provider and model are given together, or neither" });
const modelSetAgentModelResponse = z.object({ agentId: z.string().min(1), choice: agentModelSchema.nullable() });

const modelUpdateSettingsRequest = modelSettingsSchema.partial();
const modelUpdateSettingsResponse = z.object({ settings: modelSettingsSchema });

const modelSetApiKeyRequest = z.object({
  provider: modelKeyProviderIdSchema,
  apiKey: z.string().min(8).max(512),
});
const modelSetApiKeyResponse = z.object({ provider: modelProviderStatusSchema });

const modelClearApiKeyRequest = z.object({ provider: modelKeyProviderIdSchema });
const modelClearApiKeyResponse = z.object({ provider: modelProviderStatusSchema });

const modelTestConnectionRequest = z.object({ provider: modelProviderIdSchema, model: z.string().min(1).optional() });
const modelTestConnectionResponse = z.object({
  ok: z.boolean(),
  message: z.string(),
  latencyMs: z.number().int().nonnegative(),
});

/** The models a provider offers: live from the free presets (`GET /models`), else built in. */
const modelListModelsRequest = z.object({ provider: modelProviderIdSchema });
const modelListModelsResponse = z.object({
  models: z.array(modelCatalogEntrySchema),
  source: z.enum(["live", "builtin"]),
  /** Why the live list could not be fetched (the built-in list is returned instead). */
  message: z.string().nullable(),
});

export type ModelProviderId = z.infer<typeof modelProviderIdSchema>;
export type ModelKeyProviderId = z.infer<typeof modelKeyProviderIdSchema>;
export type ModelEffort = z.infer<typeof modelEffortSchema>;
export type ModelSettings = z.infer<typeof modelSettingsSchema>;
export type ModelCatalogEntry = z.infer<typeof modelCatalogEntrySchema>;
export type ModelProviderStatus = z.infer<typeof modelProviderStatusSchema>;
export type AgentModel = z.infer<typeof agentModelSchema>;

// ---------------------------------------------------------------------------
// Auto-update (docs/deployment.md #95-#101, TASK-DESKTOP-023..026)
// ---------------------------------------------------------------------------
export const updateModeSchema = z.enum(["automatic", "ask", "manual"]);
export const updateChannelSchema = z.enum(["stable", "beta", "nightly"]);

export const updateSettingsSchema = z.object({
  mode: updateModeSchema,
  channel: updateChannelSchema,
});

export const updatePhaseSchema = z.enum([
  "unsupported",
  "idle",
  "checking",
  "available",
  "not-available",
  "downloading",
  "downloaded",
  "error",
]);

export const updateErrorCodeSchema = z.enum([
  "network",
  "disk_full",
  "integrity",
  "signature",
  "metadata",
  "policy",
  "unknown",
]);

export const restartBlockerSchema = z.object({
  kind: z.enum(["agent_run", "git_operation", "verification"]),
  count: z.number().int().positive(),
  label: z.string().min(1),
});

export const updateStateSchema = z.object({
  phase: updatePhaseSchema,
  currentVersion: z.string().min(1),
  availableVersion: z.string().nullable(),
  /** Plain text; the main process strips markup from release notes before sending. */
  releaseNotes: z.string().nullable(),
  releaseDate: z.string().nullable(),
  progress: z
    .object({
      percent: z.number().min(0).max(100),
      transferred: z.number().nonnegative(),
      total: z.number().nonnegative(),
      bytesPerSecond: z.number().nonnegative(),
    })
    .nullable(),
  error: z.object({ code: updateErrorCodeSchema, message: z.string() }).nullable(),
  unsupportedReason: z.string().nullable(),
  lastCheckedAt: z.number().int().nullable(),
  settings: updateSettingsSchema,
  policy: z.object({
    enforcedMode: updateModeSchema.nullable(),
    allowedChannels: z.array(updateChannelSchema).min(1),
  }),
  restartPending: z.boolean(),
  blockers: z.array(restartBlockerSchema),
});

const updateGetStateRequest = z.object({}).optional();
const updateStateResponse = z.object({ state: updateStateSchema });
const updateCheckRequest = z.object({}).optional();
const updateDownloadRequest = z.object({}).optional();
const updateRestartRequest = z.object({ whenIdle: z.boolean().optional() }).optional();
const updateRestartResponse = z.object({
  /** True when the restart started or was scheduled for when CONFLUX is idle. */
  accepted: z.boolean(),
  blockers: z.array(restartBlockerSchema),
  state: updateStateSchema,
});
const updateCancelRestartRequest = z.object({}).optional();
const updateUpdateSettingsRequest = updateSettingsSchema.partial();

export type UpdateMode = z.infer<typeof updateModeSchema>;
export type UpdateChannel = z.infer<typeof updateChannelSchema>;
export type UpdateSettings = z.infer<typeof updateSettingsSchema>;
export type UpdatePhase = z.infer<typeof updatePhaseSchema>;
export type UpdateErrorCode = z.infer<typeof updateErrorCodeSchema>;
export type RestartBlocker = z.infer<typeof restartBlockerSchema>;
export type UpdateState = z.infer<typeof updateStateSchema>;

// ---------------------------------------------------------------------------
// Account / authentication (TASK-AUTH-001..007, docs/security.md #10-#17)
// The renderer sees profile and status only; tokens never cross the bridge.
// ---------------------------------------------------------------------------
export const authStatusSchema = z.enum(["signed_out", "signing_in", "signed_in", "expired", "error"]);

export const authUserSchema = z.object({
  id: z.string().min(1),
  email: z.string(),
  display_name: z.string(),
  avatar_url: z.string().nullable(),
});

export const authOrganizationSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  slug: z.string(),
  role: userRoleSchema,
});

export const authStateSchema = z.object({
  status: authStatusSchema,
  user: authUserSchema.nullable(),
  organizations: z.array(authOrganizationSchema),
  sessionId: z.string().nullable(),
  apiUrl: z.string(),
  deviceName: z.string(),
  /** The server could not be reached; cached profile shown, retrying in the background. */
  offline: z.boolean(),
  /** "os" = refresh token in the OS credential store; "memory" = this run only (no OS encryption). */
  credentialStorage: z.enum(["os", "memory"]),
  error: z.string().nullable(),
});

export const authDeviceSessionSchema = z.object({
  id: z.string().min(1),
  deviceName: z.string().nullable(),
  clientVersion: z.string().nullable(),
  createdAt: z.string(),
  lastSeenAt: z.string(),
  current: z.boolean(),
});

const authStateResponse = z.object({ state: authStateSchema });
const authSignInRequest = z
  .object({ apiUrl: z.string().url().max(300).optional() })
  .optional();
const authSessionsResponse = z.object({ sessions: z.array(authDeviceSessionSchema) });
const authRevokeSessionRequest = z.object({ sessionId: z.string().regex(/^ses_[0-9A-Z]{26}$/) });

export type AuthStatus = z.infer<typeof authStatusSchema>;
export type AuthUser = z.infer<typeof authUserSchema>;
export type AuthOrganization = z.infer<typeof authOrganizationSchema>;
export type AuthState = z.infer<typeof authStateSchema>;
export type AuthDeviceSession = z.infer<typeof authDeviceSessionSchema>;

// ---------------------------------------------------------------------------
// Shared (cloud) projects and tasks (Phase 3: TASK-API-PROJECT/TASK + TASK-DB-003 sync)
// ---------------------------------------------------------------------------
export const cloudTaskStatusSchema = z.enum(["backlog", "ready", "in_progress", "blocked", "in_review", "verifying", "done", "cancelled"]);
export const cloudTaskPrioritySchema = z.enum(["low", "medium", "high", "urgent"]);

export const cloudProjectSummarySchema = z.object({
  project_id: z.string(),
  organization_id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: z.string(),
  your_role: z.string().nullable(),
  pendingOperations: z.number().int().nonnegative(),
  syncState: z.string().nullable(),
  lastSyncedAt: z.number().nullable(),
  lastError: z.string().nullable(),
  /** Local workspace this shared project is linked to (enables file presence). */
  linkedWorkspaceId: z.string().nullable(),
});

/** Presence of one teammate connection (TASK-PRESENCE-001). Paths are project-relative. */
export const cloudPresenceMemberSchema = z.object({
  connection_id: z.string(),
  user_id: z.string(),
  display_name: z.string(),
  project_id: z.string(),
  status: z.enum(["active", "idle", "away"]),
  active_file: z.string().nullable(),
  cursor: z.object({ line: z.number().int(), column: z.number().int() }).nullable(),
  selection: z
    .object({ start_line: z.number().int(), start_column: z.number().int(), end_line: z.number().int(), end_column: z.number().int() })
    .nullable(),
  /** The member's agents and the file/tool each is on right now (ephemeral). */
  agents: z
    .array(z.object({ agent_id: z.string(), current_file: z.string().nullable(), current_tool: z.string().nullable() }))
    .optional(),
  /** The member's own label for that device (opt-in, at most 32 characters of plain text); teammate text. */
  device_label: z.string().nullable().optional(),
  last_seen: z.string(),
});
export const cloudRealtimeStatusSchema = z.enum(["disconnected", "connecting", "live"]);

export const cloudMemberSchema = z.object({
  user_id: z.string(),
  email: z.string(),
  display_name: z.string(),
  role: userRoleSchema,
  status: z.string(),
  joined_at: z.string(),
});

/** A pending invitation to a shared project, as the invited person sees it (they join only by accepting). */
export const cloudInvitationSchema = z.object({
  invitationId: z.string().regex(/^inv_[0-9A-Z]{26}$/),
  projectId: z.string().regex(/^proj_[0-9A-Z]{26}$/),
  projectName: z.string().max(120),
  role: userRoleSchema,
  invitedByName: z.string().max(80),
  createdAt: z.string().max(40),
  expiresAt: z.string().max(40),
});
export type CloudInvitation = z.infer<typeof cloudInvitationSchema>;

export const cloudTaskSchema = z.object({
  task_id: z.string(),
  project_id: z.string(),
  title: z.string(),
  description: z.string().nullable(),
  status: z.string(),
  priority: z.string(),
  assignee_type: z.string().nullable(),
  assignee_id: z.string().nullable(),
  blocked_reason: z.string().nullable(),
  version: z.number().int(),
  created_by_id: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
  completed_at: z.number().nullable(),
  /** "local" = optimistic change not yet acknowledged by the server. */
  origin: z.enum(["server", "local"]),
});

export const cloudFailedOperationSchema = z.object({
  operationId: z.string(),
  commandType: z.string(),
  state: z.string(),
  lastError: z.string().nullable(),
  aggregateId: z.string().nullable(),
});

export const cloudProjectDetailSchema = z.object({
  project: cloudProjectSummarySchema,
  tasks: z.array(cloudTaskSchema),
  failedOperations: z.array(cloudFailedOperationSchema),
});

// ---------------------------------------------------------------------------
// Team: agents across every member's devices (docs/plans/multi-device-agents.md, slice 2).
// Read-only coordination state from the server; names, titles and notes are teammate
// content (display as text, never as markup or instructions).
// ---------------------------------------------------------------------------
export const teamAgentSchema = z.object({
  agent_id: z.string(),
  name: z.string(),
  role: z.string(),
  owner: z.object({ user_id: z.string(), display_name: z.string().nullable() }),
  /** Runs on this device. */
  this_device: z.boolean(),
  /** This device's local agent id (only for agents of this device). */
  local_agent_id: z.string().nullable().optional(),
  status: z.string(),
  online: z.boolean(),
  current_task_id: z.string().nullable(),
  current_run_id: z.string().nullable(),
  /** Waiting: the task it takes once what that task waits on is done (servers before it omit it). */
  waiting_task_id: z.string().nullable().optional(),
  last_heartbeat_at: z.string(),
});
export const teamRunSchema = z.object({
  run_id: z.string(),
  agent_id: z.string(),
  task_id: z.string(),
  status: z.string(),
  /** Latest progress the agent reported (carried into a handoff). */
  progress_note: z.string().nullable(),
  continues_run_id: z.string().nullable(),
  started_at: z.string(),
  /** Set once the run has ended (handoffs). */
  ended_at: z.string().nullable().optional(),
});
export const teamClaimSchema = z.object({
  claim_id: z.string(),
  resource_key: z.string(),
  agent: z.object({ agent_id: z.string(), name: z.string(), owner_user_id: z.string() }),
  run_id: z.string(),
  task: z.object({ task_id: z.string(), title: z.string().nullable() }).nullable(),
  expires_at: z.string(),
});
export const teamDependencySchema = z.object({
  dependency_id: z.string(),
  /** The task that waits. */
  source_task_id: z.string(),
  /** The task it waits on. */
  target_task_id: z.string(),
  dependency_type: z.string(),
  status: z.enum(["pending", "satisfied"]),
  target_status: z.string().nullable(),
});
export const teamTaskSchema = z.object({
  task_id: z.string(),
  title: z.string(),
  status: z.string(),
  priority: z.string(),
  /** The work item this task is a subtask of (slice 6). */
  parent_task_id: z.string().nullable().optional(),
  assignee: z.object({ type: z.string(), id: z.string() }).nullable().optional(),
});
/** An agent and its owner as the server names them. */
export const teamAgentPersonSchema = z.object({
  agent_id: z.string(),
  name: z.string(),
  owner_user_id: z.string(),
  owner_name: z.string().nullable(),
});
/** A note between agents (or from a person to agents) about shared work (slice 6). Teammate text. */
/** A message of a shared project's team chat (people only; teammate data, shown as plain text). */
export const teamChatMessageSchema = z.object({
  messageId: z.string().regex(/^cht_[0-9A-Z]{26}$/),
  author: z.object({ userId: z.string().max(64), name: z.string().max(80).nullable() }),
  body: z.string().max(4000),
  createdAt: z.string().max(40),
});
export type TeamChatMessage = z.infer<typeof teamChatMessageSchema>;

export const teamMessageSchema = z.object({
  message_id: z.string(),
  from: z.object({
    type: z.string(),
    agent_id: z.string().nullable(),
    agent_name: z.string().nullable(),
    user_id: z.string(),
    user_name: z.string().nullable(),
  }),
  to_agent: teamAgentPersonSchema.nullable(),
  work_task_id: z.string().nullable(),
  task_id: z.string().nullable(),
  message_type: z.string(),
  body: z.string(),
  delivered_at: z.string().nullable(),
  created_at: z.string(),
});
/** A changed file a teammate's device did not share (slice 7): path and a fixed reason only. */
export const teamWithheldFileSchema = z.object({ path: z.string(), reason: z.string() });
/** What this device did with a teammate's changeset (counts of files by outcome). */
export const teamLocalApplySchema = z.object({
  /** `incomplete`: some files were not approved or could not be claimed; a later run tries again. */
  status: z.enum(["done", "incomplete"]),
  applied: z.number().int().nonnegative(),
  merged: z.number().int().nonnegative(),
  already: z.number().int().nonnegative(),
  conflicts: z.number().int().nonnegative(),
  refused: z.number().int().nonnegative(),
  applied_at: z.number(),
});
/** The code one agent run shared with the team (slice 7: changesets between devices). Metadata only. */
export const teamChangesetSchema = z.object({
  changeset_id: z.string(),
  run_id: z.string(),
  task_id: z.string(),
  work_task_id: z.string().nullable(),
  agent: teamAgentPersonSchema.nullable(),
  kind: z.enum(["complete", "partial"]),
  file_count: z.number().int().nonnegative(),
  withheld_count: z.number().int().nonnegative(),
  withheld: z.array(teamWithheldFileSchema),
  created_at: z.string(),
  expires_at: z.string().nullable(),
  /** Its file contents are no longer kept (30 days after the work was done). */
  expired: z.boolean(),
  /** What this device did with it; null when it was never applied here. */
  local: teamLocalApplySchema.nullable(),
});
export const teamChangeOutcomeSchema = z.enum(["applied", "merged", "already", "conflict", "refused", "skipped"]);
/** One file of a teammate's changeset with its texts, and how the same file stands in this checkout. Teammate content. */
export const teamChangesetFileSchema = z.object({
  path: z.string(),
  op: z.enum(["create", "modify", "delete"]),
  base_text: z.string().nullable(),
  after_text: z.string().nullable(),
  /** Applying it can make code run on this device (scripts, manifests, CI and editor tasks): needs a person's confirmation. */
  exec_sensitive: z.boolean(),
  /** The same file in this checkout: their version, their base, absent, or something else. */
  local: z.enum(["same_as_after", "same_as_base", "missing", "differs", "unreadable", "unsafe"]),
  /** The last apply on this device, if any. */
  outcome: z.string().nullable(),
  reason: z.string().nullable(),
  /** Their version was kept outside the workspace after a conflict (Compare). */
  has_incoming: z.boolean(),
});
/**
 * A teammate's shared project files (a snapshot of their folder, "Share my project files"):
 * metadata only. Teammate data: render as text.
 */
export const teamSnapshotSchema = z.object({
  snapshotId: z.string().regex(/^snp_[0-9A-Z]{26}$/),
  author: z.object({ userId: z.string(), name: z.string().nullable() }),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  withheldCount: z.number().int().nonnegative(),
  /** Files their device did not share, and why (sensitive, secret, local_path, too_large, binary, limit, ignored, other). */
  withheld: z.array(teamWithheldFileSchema),
  createdAt: z.string(),
});
/** What this folder last got from a teammate's project files. */
export const teamSnapshotSyncedSchema = z.object({
  snapshotId: z.string(),
  /** This folder has their latest shared files. */
  upToDate: z.boolean(),
  local: teamLocalApplySchema.nullable(),
  /** Files that differed here: your version was kept, theirs is kept aside (Compare / Take theirs / Keep mine). */
  conflicts: z.array(z.string()),
  /** Files that can run code, not written until a person confirms. */
  needsConfirmation: z.array(z.string()),
});
export const teamSnapshotImportSummarySchema = z.object({
  applied: z.number().int().nonnegative(),
  merged: z.number().int().nonnegative(),
  already: z.number().int().nonnegative(),
  deleted: z.number().int().nonnegative(),
  conflicts: z.array(z.string()),
  refused: z.array(z.object({ path: z.string(), reason: z.string() })),
  needsConfirmation: z.array(z.string()),
});
export const teamSnapshotProgressPhaseSchema = z.enum(["scanning", "uploading", "publishing", "downloading", "writing"]);
export const teamStatusSchema = z.object({
  project_id: z.string(),
  agents: z.array(teamAgentSchema),
  runs: z.array(teamRunSchema),
  claims: z.array(teamClaimSchema),
  dependencies: z.array(teamDependencySchema),
  ready_tasks: z.array(teamTaskSchema),
  /** Recent runs that ended without finishing their task (handed off, abandoned, failed, cancelled), newest first. */
  handoffs: z.array(teamRunSchema).default([]),
  /** Recent tasks of any status, for naming current, blocked and handed-off work. */
  tasks: z.array(teamTaskSchema).default([]),
  /** Recent messages between agents (and from people to agents), newest first. */
  messages: z.array(teamMessageSchema).default([]),
  /** Recent changesets of the project (metadata), newest first, with this device's apply (slice 7). */
  changesets: z.array(teamChangesetSchema).default([]),
});
export type TeamStatus = z.infer<typeof teamStatusSchema>;
export type TeamChangeset = z.infer<typeof teamChangesetSchema>;
export type TeamChangesetFile = z.infer<typeof teamChangesetFileSchema>;
export type TeamLocalApply = z.infer<typeof teamLocalApplySchema>;
export type TeamSnapshot = z.infer<typeof teamSnapshotSchema>;
export type TeamSnapshotSynced = z.infer<typeof teamSnapshotSyncedSchema>;
export type TeamSnapshotImportSummary = z.infer<typeof teamSnapshotImportSummarySchema>;
export type TeamMessage = z.infer<typeof teamMessageSchema>;
export type TeamAgentPerson = z.infer<typeof teamAgentPersonSchema>;
export type TeamAgent = z.infer<typeof teamAgentSchema>;
export type TeamRun = z.infer<typeof teamRunSchema>;
export type TeamClaim = z.infer<typeof teamClaimSchema>;
export type TeamDependency = z.infer<typeof teamDependencySchema>;
export type TeamTask = z.infer<typeof teamTaskSchema>;

const cloudProjectIdSchema = z.string().regex(/^proj_[0-9A-Z]{26}$/);
/** Automatic receive of teammates' finished changes (G4): not decided yet, on, or off. */
export const teamAutoReceiveModeSchema = z.enum(["ask", "on", "off"]);
export type TeamAutoReceiveMode = z.infer<typeof teamAutoReceiveModeSchema>;
const cloudTaskIdSchema = z.string().regex(/^task_[0-9A-Z]{26}$/);
const cloudListResponse = z.object({ signedIn: z.boolean(), projects: z.array(cloudProjectSummarySchema) });

export type CloudProjectSummary = z.infer<typeof cloudProjectSummarySchema>;
export type CloudTask = z.infer<typeof cloudTaskSchema>;
export type CloudProjectDetail = z.infer<typeof cloudProjectDetailSchema>;
export type CloudTaskStatus = z.infer<typeof cloudTaskStatusSchema>;
export type CloudPresenceMember = z.infer<typeof cloudPresenceMemberSchema>;
export type CloudRealtimeStatus = z.infer<typeof cloudRealtimeStatusSchema>;
export type CloudMember = z.infer<typeof cloudMemberSchema>;

export const ipcChannels = {
  "app:getVersion": {
    request: appGetVersionRequest,
    response: appGetVersionResponse,
  },
  "app:ping": {
    request: appPingRequest,
    response: appPingResponse,
  },
  "deepLink:takePending": {
    request: deepLinkTakePendingRequest,
    response: deepLinkTakePendingResponse,
  },
  "workspace:openFolder": {
    request: workspaceOpenFolderRequest,
    response: workspaceOpenFolderResponse,
  },
  "workspace:getActive": {
    request: workspaceGetActiveRequest,
    response: workspaceGetActiveResponse,
  },
  "workspace:listDirectory": {
    request: workspaceListDirectoryRequest,
    response: workspaceListDirectoryResponse,
  },
  "workspace:listDirectoryLazy": {
    request: workspaceListDirectoryLazyRequest,
    response: workspaceListDirectoryLazyResponse,
  },
  "workspace:getMemoryLimits": {
    request: workspaceGetMemoryLimitsRequest,
    response: workspaceGetMemoryLimitsResponse,
  },
  "workspace:configureMemoryLimits": {
    request: workspaceConfigureMemoryLimitsRequest,
    response: workspaceConfigureMemoryLimitsResponse,
  },
  "workspace:revealInExplorer": {
    request: workspaceRevealInExplorerRequest,
    response: workspaceRevealInExplorerResponse,
  },
  "window:setTaskbarProgress": {
    request: windowSetTaskbarProgressRequest,
    response: windowSetTaskbarProgressResponse,
  },
  "window:flashFrame": {
    request: windowFlashFrameRequest,
    response: windowFlashFrameResponse,
  },
  "authz:checkPermission": {
    request: authzCheckPermissionRequest,
    response: authzCheckPermissionResponse,
  },
  "authz:listMemberships": {
    request: authzListMembershipsRequest,
    response: authzListMembershipsResponse,
  },
  "authz:checkResourceAccess": {
    request: authzCheckResourceAccessRequest,
    response: authzCheckResourceAccessResponse,
  },
  "enterprise:getOrg": {
    request: enterpriseGetOrgRequest,
    response: enterpriseGetOrgResponse,
  },
  "enterprise:updatePolicy": {
    request: enterpriseUpdatePolicyRequest,
    response: enterpriseUpdatePolicyResponse,
  },
  "enterprise:listTeams": {
    request: enterpriseListTeamsRequest,
    response: enterpriseListTeamsResponse,
  },
  "enterprise:getSsoConfig": {
    request: enterpriseGetSsoConfigRequest,
    response: enterpriseGetSsoConfigResponse,
  },
  "enterprise:updateSsoConfig": {
    request: enterpriseUpdateSsoConfigRequest,
    response: enterpriseUpdateSsoConfigResponse,
  },
  "enterprise:scimSync": {
    request: enterpriseScimSyncRequest,
    response: enterpriseScimSyncResponse,
  },
  "cost:recordUsage": {
    request: costRecordUsageRequest,
    response: costRecordUsageResponse,
  },
  "cost:getUsageSummary": {
    request: costGetUsageSummaryRequest,
    response: costGetUsageSummaryResponse,
  },
  "cost:setBudget": {
    request: costSetBudgetRequest,
    response: costSetBudgetResponse,
  },
  "cost:getBudget": {
    request: costGetBudgetRequest,
    response: costGetBudgetResponse,
  },
  "cost:checkRunBudget": {
    request: costCheckRunBudgetRequest,
    response: costCheckRunBudgetResponse,
  },
  "platform:listProjects": {
    request: platformListProjectsRequest,
    response: platformListProjectsResponse,
  },
  "platform:getProject": {
    request: platformGetProjectRequest,
    response: platformGetProjectResponse,
  },
  "platform:createProject": {
    request: platformCreateProjectRequest,
    response: platformCreateProjectResponse,
  },
  "platform:listTasks": {
    request: platformListTasksRequest,
    response: platformListTasksResponse,
  },
  "platform:getTask": {
    request: platformGetTaskRequest,
    response: platformGetTaskResponse,
  },
  "platform:createTask": {
    request: platformCreateTaskRequest,
    response: platformCreateTaskResponse,
  },
  "platform:updateTask": {
    request: platformUpdateTaskRequest,
    response: platformUpdateTaskResponse,
  },
  "platform:listAgents": {
    request: platformListAgentsRequest,
    response: platformListAgentsResponse,
  },
  "platform:getAgent": {
    request: platformGetAgentRequest,
    response: platformGetAgentResponse,
  },
  "platform:registerAgent": {
    request: platformRegisterAgentRequest,
    response: platformRegisterAgentResponse,
  },
  "platform:triggerRun": {
    request: platformTriggerRunRequest,
    response: platformTriggerRunResponse,
  },
  "platform:getRun": {
    request: platformGetRunRequest,
    response: platformGetRunResponse,
  },
  "platform:listRuns": {
    request: platformListRunsRequest,
    response: platformListRunsResponse,
  },
  "platform:cancelRun": {
    request: platformCancelRunRequest,
    response: platformCancelRunResponse,
  },
  "platform:publishEvent": {
    request: platformPublishEventRequest,
    response: platformPublishEventResponse,
  },
  "platform:getEvents": {
    request: platformGetEventsRequest,
    response: platformGetEventsResponse,
  },
  "platform:triggerVerification": {
    request: platformTriggerVerificationRequest,
    response: platformTriggerVerificationResponse,
  },
  "platform:getVerification": {
    request: platformGetVerificationRequest,
    response: platformGetVerificationResponse,
  },
  "platform:createApiKey": {
    request: platformCreateApiKeyRequest,
    response: platformCreateApiKeyResponse,
  },
  "platform:listApiKeys": {
    request: platformListApiKeysRequest,
    response: platformListApiKeysResponse,
  },
  "platform:revokeApiKey": {
    request: platformRevokeApiKeyRequest,
    response: platformRevokeApiKeyResponse,
  },
  "platform:registerWebhook": {
    request: platformRegisterWebhookRequest,
    response: platformRegisterWebhookResponse,
  },
  "platform:listWebhooks": {
    request: platformListWebhooksRequest,
    response: platformListWebhooksResponse,
  },
  "platform:triggerWebhook": {
    request: platformTriggerWebhookRequest,
    response: platformTriggerWebhookResponse,
  },
  "ecosystem:agent:publish": {
    request: ecosystemPublishAgentRequest,
    response: ecosystemPublishAgentResponse,
  },
  "ecosystem:agent:get": {
    request: ecosystemGetAgentRequest,
    response: ecosystemGetAgentResponse,
  },
  "ecosystem:agent:list": {
    request: ecosystemListAgentsRequest,
    response: ecosystemListAgentsResponse,
  },
  "ecosystem:agent:verify": {
    request: ecosystemVerifyAgentRequest,
    response: ecosystemVerifyAgentResponse,
  },
  "ecosystem:agent:revoke": {
    request: ecosystemRevokeAgentRequest,
    response: ecosystemRevokeAgentResponse,
  },
  "ecosystem:agent:isRevoked": {
    request: ecosystemIsAgentRevokedRequest,
    response: ecosystemIsAgentRevokedResponse,
  },
  "ecosystem:tool:publish": {
    request: ecosystemPublishToolRequest,
    response: ecosystemPublishToolResponse,
  },
  "ecosystem:tool:get": {
    request: ecosystemGetToolRequest,
    response: ecosystemGetToolResponse,
  },
  "ecosystem:tool:list": {
    request: ecosystemListToolsRequest,
    response: ecosystemListToolsResponse,
  },
  "ecosystem:extension:review": {
    request: ecosystemReviewExtensionRequest,
    response: ecosystemReviewExtensionResponse,
  },
  "workspace:readFile": {
    request: workspaceReadFileRequest,
    response: workspaceReadFileResponse,
  },
  "workspace:writeFile": {
    request: workspaceWriteFileRequest,
    response: workspaceWriteFileResponse,
  },
  /** A new empty file (and the folders above it); refused if anything is already there. Needs `write:files`; audited. */
  "workspace:createFile": {
    request: workspaceCreateFileRequest,
    response: workspaceCreateFileResponse,
  },
  /** A new folder (and the folders above it); refused if anything is already there. Needs `write:files`; audited. */
  "workspace:createDirectory": {
    request: workspaceCreateDirectoryRequest,
    response: workspaceCreateDirectoryResponse,
  },
  /** Renames or moves a file or folder inside the workspace; refused if the new path exists. Needs `write:files`; audited. */
  "workspace:renamePath": {
    request: workspaceRenamePathRequest,
    response: workspaceRenamePathResponse,
  },
  /** Deletes a file, a folder with its contents, or a link (never its target). Needs `write:files`; audited. */
  "workspace:deletePath": {
    request: workspaceDeletePathRequest,
    response: workspaceDeletePathResponse,
  },
  "editor:getState": {
    request: editorGetStateRequest,
    response: editorGetStateResponse,
  },
  "editor:saveState": {
    request: editorSaveStateRequest,
    response: editorSaveStateResponse,
  },
  "terminal:listShells": {
    request: terminalListShellsRequest,
    response: terminalListShellsResponse,
  },
  "terminal:create": {
    request: terminalCreateRequest,
    response: terminalCreateResponse,
  },
  "terminal:write": {
    request: terminalWriteRequest,
    response: terminalWriteResponse,
  },
  "terminal:resize": {
    request: terminalResizeRequest,
    response: terminalResizeResponse,
  },
  "terminal:dispose": {
    request: terminalDisposeRequest,
    response: terminalDisposeResponse,
  },
  "terminal:getState": {
    request: terminalGetStateRequest,
    response: terminalGetStateResponse,
  },
  "terminal:saveState": {
    request: terminalSaveStateRequest,
    response: terminalSaveStateResponse,
  },
  "git:getStatus": {
    request: gitGetStatusRequest,
    response: gitGetStatusResponse,
  },
  "git:init": {
    request: gitInitRequest,
    response: gitInitResponse,
  },
  "git:clone": {
    request: gitCloneRequest,
    response: gitCloneResponse,
  },
  "git:getLog": {
    request: gitGetLogRequest,
    response: gitGetLogResponse,
  },
  "git:getDiff": {
    request: gitGetDiffRequest,
    response: gitGetDiffResponse,
  },
  "git:listBranches": {
    request: gitListBranchesRequest,
    response: gitListBranchesResponse,
  },
  "git:switchBranch": {
    request: gitSwitchBranchRequest,
    response: gitSwitchBranchResponse,
  },
  "git:stage": {
    request: gitStageRequest,
    response: gitStageResponse,
  },
  "git:unstage": {
    request: gitUnstageRequest,
    response: gitUnstageResponse,
  },
  "git:commit": {
    request: gitCommitRequest,
    response: gitCommitResponse,
  },
  "git:fetch": {
    request: gitFetchRequest,
    response: gitFetchResponse,
  },
  "git:pull": {
    request: gitPullRequest,
    response: gitPullResponse,
  },
  "git:push": {
    request: gitPushRequest,
    response: gitPushResponse,
  },
  "git:getCommitProvenance": {
    request: gitGetCommitProvenanceRequest,
    response: gitGetCommitProvenanceResponse,
  },
  "git:requestPushApproval": {
    request: gitRequestPushApprovalRequest,
    response: gitRequestPushApprovalResponse,
  },
  "git:approvePush": {
    request: gitApprovePushRequest,
    response: gitApprovePushResponse,
  },
  "git:rejectPush": {
    request: gitRejectPushRequest,
    response: gitRejectPushResponse,
  },
  "git:getPushApprovals": {
    request: gitGetPushApprovalsRequest,
    response: gitGetPushApprovalsResponse,
  },
  "git:createPullRequest": {
    request: gitCreatePullRequestRequest,
    response: gitCreatePullRequestResponse,
  },
  "git:getPullRequests": {
    request: gitGetPullRequestsRequest,
    response: gitGetPullRequestsResponse,
  },
  "git:getPullRequestDetails": {
    request: gitGetPullRequestDetailsRequest,
    response: gitGetPullRequestDetailsResponse,
  },
  "git:updatePullRequest": {
    request: gitUpdatePullRequestRequest,
    response: gitUpdatePullRequestResponse,
  },
  "git:mergePullRequest": {
    request: gitMergePullRequestRequest,
    response: gitMergePullRequestResponse,
  },
  "git:addReviewComment": {
    request: gitAddReviewCommentRequest,
    response: gitAddReviewCommentResponse,
  },
  "git:listReviewComments": {
    request: gitListReviewCommentsRequest,
    response: gitListReviewCommentsResponse,
  },
  "git:resolveReviewComment": {
    request: gitResolveReviewCommentRequest,
    response: gitResolveReviewCommentResponse,
  },
  "git:recordCheckRun": {
    request: gitRecordCheckRunRequest,
    response: gitRecordCheckRunResponse,
  },
  "git:listCheckRuns": {
    request: gitListCheckRunsRequest,
    response: gitListCheckRunsResponse,
  },
  "git:setBranchProtection": {
    request: gitSetBranchProtectionRequest,
    response: gitSetBranchProtectionResponse,
  },
  "git:getBranchProtections": {
    request: gitGetBranchProtectionsRequest,
    response: gitGetBranchProtectionsResponse,
  },
  "git:evaluateBranchProtection": {
    request: gitEvaluateBranchProtectionRequest,
    response: gitEvaluateBranchProtectionResponse,
  },
  "git:remote:listConnections": {
    request: gitRemoteListConnectionsRequest,
    response: gitRemoteListConnectionsResponse,
  },
  "git:remote:connect": {
    request: gitRemoteConnectRequest,
    response: gitRemoteConnectResponse,
  },
  "git:remote:disconnect": {
    request: gitRemoteDisconnectRequest,
    response: gitRemoteDisconnectResponse,
  },
  "git:remote:testConnection": {
    request: gitRemoteTestConnectionRequest,
    response: gitRemoteTestConnectionResponse,
  },
  "git:remote:discoverRepositories": {
    request: gitRemoteDiscoverRepositoriesRequest,
    response: gitRemoteDiscoverRepositoriesResponse,
  },
  "git:remote:getRepository": {
    request: gitRemoteGetRepositoryRequest,
    response: gitRemoteGetRepositoryResponse,
  },
  "git:remote:syncMetadata": {
    request: gitRemoteSyncMetadataRequest,
    response: gitRemoteSyncMetadataResponse,
  },
  "git:remote:linkWorkspace": {
    request: gitRemoteLinkWorkspaceRequest,
    response: gitRemoteLinkWorkspaceResponse,
  },
  "git:remote:getWorkspaceLink": {
    request: gitRemoteGetWorkspaceLinkRequest,
    response: gitRemoteGetWorkspaceLinkResponse,
  },
  "issue:listConnections": {
    request: issueListConnectionsRequest,
    response: issueListConnectionsResponse,
  },
  "issue:connect": {
    request: issueConnectRequest,
    response: issueConnectResponse,
  },
  "issue:disconnect": {
    request: issueDisconnectRequest,
    response: issueDisconnectResponse,
  },
  "issue:testConnection": {
    request: issueTestConnectionRequest,
    response: issueTestConnectionResponse,
  },
  "issue:listProjects": {
    request: issueListProjectsRequest,
    response: issueListProjectsResponse,
  },
  "issue:searchIssues": {
    request: issueSearchIssuesRequest,
    response: issueSearchIssuesResponse,
  },
  "issue:importTask": {
    request: issueImportTaskRequest,
    response: issueImportTaskResponse,
  },
  "issue:listTasks": {
    request: issueListTasksRequest,
    response: issueListTasksResponse,
  },
  "issue:updateTask": {
    request: issueUpdateTaskRequest,
    response: issueUpdateTaskResponse,
  },
  "issue:syncStatus": {
    request: issueSyncStatusRequest,
    response: issueSyncStatusResponse,
  },
  "ci:listRuns": {
    request: ciListRunsRequest,
    response: ciListRunsResponse,
  },
  "ci:getRun": {
    request: ciGetRunRequest,
    response: ciGetRunResponse,
  },
  "ci:trigger": {
    request: ciTriggerRequest,
    response: ciTriggerResponse,
  },
  "ci:cancel": {
    request: ciCancelRequest,
    response: ciCancelResponse,
  },
  "ci:getJobLogs": {
    request: ciGetJobLogsRequest,
    response: ciGetJobLogsResponse,
  },
  "ci:mapToVerification": {
    request: ciMapToVerificationRequest,
    response: ciMapToVerificationResponse,
  },
  "observability:listConnections": {
    request: observabilityListConnectionsRequest,
    response: observabilityListConnectionsResponse,
  },
  "observability:connectAccount": {
    request: observabilityConnectAccountRequest,
    response: observabilityConnectAccountResponse,
  },
  "observability:disconnectAccount": {
    request: observabilityDisconnectAccountRequest,
    response: observabilityDisconnectAccountResponse,
  },
  "observability:testConnection": {
    request: observabilityTestConnectionRequest,
    response: observabilityTestConnectionResponse,
  },
  "observability:listIncidents": {
    request: observabilityListIncidentsRequest,
    response: observabilityListIncidentsResponse,
  },
  "observability:getIncident": {
    request: observabilityGetIncidentRequest,
    response: observabilityGetIncidentResponse,
  },
  "observability:updateIncidentStatus": {
    request: observabilityUpdateIncidentStatusRequest,
    response: observabilityUpdateIncidentStatusResponse,
  },
  "observability:importIncidentToTask": {
    request: observabilityImportIncidentToTaskRequest,
    response: observabilityImportIncidentToTaskResponse,
  },
  "communication:listChannels": {
    request: communicationListChannelsRequest,
    response: communicationListChannelsResponse,
  },
  "communication:createChannel": {
    request: communicationCreateChannelRequest,
    response: communicationCreateChannelResponse,
  },
  "communication:updateChannel": {
    request: communicationUpdateChannelRequest,
    response: communicationUpdateChannelResponse,
  },
  "communication:deleteChannel": {
    request: communicationDeleteChannelRequest,
    response: communicationDeleteChannelResponse,
  },
  "communication:testChannel": {
    request: communicationTestChannelRequest,
    response: communicationTestChannelResponse,
  },
  "communication:dispatchNotification": {
    request: communicationDispatchNotificationRequest,
    response: communicationDispatchNotificationResponse,
  },
  "communication:listDispatches": {
    request: communicationListDispatchesRequest,
    response: communicationListDispatchesResponse,
  },
  "deployment:listConnections": {
    request: deploymentListConnectionsRequest,
    response: deploymentListConnectionsResponse,
  },
  "deployment:connectAccount": {
    request: deploymentConnectAccountRequest,
    response: deploymentConnectAccountResponse,
  },
  "deployment:disconnectAccount": {
    request: deploymentDisconnectAccountRequest,
    response: deploymentDisconnectAccountResponse,
  },
  "deployment:testConnection": {
    request: deploymentTestConnectionRequest,
    response: deploymentTestConnectionResponse,
  },
  "deployment:listDeployments": {
    request: deploymentListDeploymentsRequest,
    response: deploymentListDeploymentsResponse,
  },
  "deployment:getDeployment": {
    request: deploymentGetDeploymentRequest,
    response: deploymentGetDeploymentResponse,
  },
  "deployment:createDeployment": {
    request: deploymentCreateDeploymentRequest,
    response: deploymentCreateDeploymentResponse,
  },
  "deployment:approveProductionDeployment": {
    request: deploymentApproveProductionDeploymentRequest,
    response: deploymentApproveProductionDeploymentResponse,
  },
  "deployment:rollback": {
    request: deploymentRollbackRequest,
    response: deploymentRollbackResponse,
  },
  "deployment:listAuditLogs": {
    request: deploymentListAuditLogsRequest,
    response: deploymentListAuditLogsResponse,
  },
  "mcp:listServers": {
    request: mcpListServersRequest,
    response: mcpListServersResponse,
  },
  "mcp:getServer": {
    request: mcpGetServerRequest,
    response: mcpGetServerResponse,
  },
  "mcp:registerServer": {
    request: mcpRegisterServerRequest,
    response: mcpRegisterServerResponse,
  },
  "mcp:unregisterServer": {
    request: mcpUnregisterServerRequest,
    response: mcpUnregisterServerResponse,
  },
  "mcp:startServer": {
    request: mcpStartServerRequest,
    response: mcpStartServerResponse,
  },
  "mcp:stopServer": {
    request: mcpStopServerRequest,
    response: mcpStopServerResponse,
  },
  "mcp:getManifest": {
    request: mcpGetManifestRequest,
    response: mcpGetManifestResponse,
  },
  "mcp:updateToolStatus": {
    request: mcpUpdateToolStatusRequest,
    response: mcpUpdateToolStatusResponse,
  },
  "mcp:evaluatePermission": {
    request: mcpEvaluatePermissionRequest,
    response: mcpEvaluatePermissionResponse,
  },
  "mcp:invokeTool": {
    request: mcpInvokeToolRequest,
    response: mcpInvokeToolResponse,
  },
  "mcp:listAuditLogs": {
    request: mcpListAuditLogsRequest,
    response: mcpListAuditLogsResponse,
  },
  "mcp:checkHealth": {
    request: mcpCheckHealthRequest,
    response: mcpCheckHealthResponse,
  },
  "mcp:revokeServer": {
    request: mcpRevokeServerRequest,
    response: mcpRevokeServerResponse,
  },
  "remoteAgent:listRunners": {
    request: remoteAgentListRunnersRequest,
    response: remoteAgentListRunnersResponse,
  },
  "remoteAgent:getRunner": {
    request: remoteAgentGetRunnerRequest,
    response: remoteAgentGetRunnerResponse,
  },
  "remoteAgent:registerRunner": {
    request: remoteAgentRegisterRunnerRequest,
    response: remoteAgentRegisterRunnerResponse,
  },
  "remoteAgent:unregisterRunner": {
    request: remoteAgentUnregisterRunnerRequest,
    response: remoteAgentUnregisterRunnerResponse,
  },
  "remoteAgent:heartbeat": {
    request: remoteAgentHeartbeatRequest,
    response: remoteAgentHeartbeatResponse,
  },
  "remoteAgent:assignRun": {
    request: remoteAgentAssignRunRequest,
    response: remoteAgentAssignRunResponse,
  },
  "remoteAgent:grantLease": {
    request: remoteAgentGrantLeaseRequest,
    response: remoteAgentGrantLeaseResponse,
  },
  "remoteAgent:validateLease": {
    request: remoteAgentValidateLeaseRequest,
    response: remoteAgentValidateLeaseResponse,
  },
  "remoteAgent:reconcileResult": {
    request: remoteAgentReconcileResultRequest,
    response: remoteAgentReconcileResultResponse,
  },
  "remoteAgent:drainRunner": {
    request: remoteAgentDrainRunnerRequest,
    response: remoteAgentDrainRunnerResponse,
  },
  "remoteAgent:listLeases": {
    request: remoteAgentListLeasesRequest,
    response: remoteAgentListLeasesResponse,
  },
  "remoteAgent:revokeLease": {
    request: remoteAgentRevokeLeaseRequest,
    response: remoteAgentRevokeLeaseResponse,
  },
  "remoteAgent:listExecutionResults": {
    request: remoteAgentListExecutionResultsRequest,
    response: remoteAgentListExecutionResultsResponse,
  },
  "execution:evaluatePlacement": {
    request: executionEvaluatePlacementRequest,
    response: executionEvaluatePlacementResponse,
  },
  "execution:getPlacementDecision": {
    request: executionGetPlacementDecisionRequest,
    response: executionGetPlacementDecisionResponse,
  },
  "execution:listPlacementHistory": {
    request: executionListPlacementHistoryRequest,
    response: executionListPlacementHistoryResponse,
  },
  "execution:getPolicy": {
    request: executionGetPolicyRequest,
    response: executionGetPolicyResponse,
  },
  "execution:updatePolicy": {
    request: executionUpdatePolicyRequest,
    response: executionUpdatePolicyResponse,
  },
  "execution:executeWithPlacement": {
    request: executionExecuteWithPlacementRequest,
    response: executionExecuteWithPlacementResponse,
  },
  "resource:getRunUsage": {
    request: resourceGetRunUsageRequest,
    response: resourceGetRunUsageResponse,
  },
  "resource:setBudget": {
    request: resourceSetBudgetRequest,
    response: resourceSetBudgetResponse,
  },
  "resource:getBudget": {
    request: resourceGetBudgetRequest,
    response: resourceGetBudgetResponse,
  },
  "resource:getQueueStatus": {
    request: resourceGetQueueStatusRequest,
    response: resourceGetQueueStatusResponse,
  },
  "resource:enqueueRun": {
    request: resourceEnqueueRunRequest,
    response: resourceEnqueueRunResponse,
  },
  "resource:cancelQueuedRun": {
    request: resourceCancelQueuedRunRequest,
    response: resourceCancelQueuedRunResponse,
  },
  "resource:listViolations": {
    request: resourceListViolationsRequest,
    response: resourceListViolationsResponse,
  },
  "recovery:listCheckpoints": {
    request: recoveryListCheckpointsRequest,
    response: recoveryListCheckpointsResponse,
  },
  "recovery:createCheckpoint": {
    request: recoveryCreateCheckpointRequest,
    response: recoveryCreateCheckpointResponse,
  },
  "recovery:resumeFromCheckpoint": {
    request: recoveryResumeFromCheckpointRequest,
    response: recoveryResumeFromCheckpointResponse,
  },
  "recovery:resumeInterruptedRun": {
    request: recoveryResumeInterruptedRunRequest,
    response: recoveryResumeInterruptedRunResponse,
  },
  "recovery:listOrphanProcesses": {
    request: recoveryListOrphanProcessesRequest,
    response: recoveryListOrphanProcessesResponse,
  },
  "recovery:reapOrphans": {
    request: recoveryReapOrphansRequest,
    response: recoveryReapOrphansResponse,
  },
  "recovery:getStatus": {
    request: recoveryGetStatusRequest,
    response: recoveryGetStatusResponse,
  },
  "offline:getStatus": {
    request: offlineGetStatusRequest,
    response: offlineGetStatusResponse,
  },
  "offline:setSimulatedStatus": {
    request: offlineSetSimulatedStatusRequest,
    response: offlineSetSimulatedStatusResponse,
  },
  "offline:listMutations": {
    request: offlineListMutationsRequest,
    response: offlineListMutationsResponse,
  },
  "offline:queueMutation": {
    request: offlineQueueMutationRequest,
    response: offlineQueueMutationResponse,
  },
  "offline:retryMutation": {
    request: offlineRetryMutationRequest,
    response: offlineRetryMutationResponse,
  },
  "offline:discardMutation": {
    request: offlineDiscardMutationRequest,
    response: offlineDiscardMutationResponse,
  },
  "offline:triggerSync": {
    request: offlineTriggerSyncRequest,
    response: offlineTriggerSyncResponse,
  },
  "security:getPrivacySettings": {
    request: securityGetPrivacySettingsRequest,
    response: securityGetPrivacySettingsResponse,
  },
  "security:updatePrivacySettings": {
    request: securityUpdatePrivacySettingsRequest,
    response: securityUpdatePrivacySettingsResponse,
  },
  "security:detectSecrets": {
    request: securityDetectSecretsRequest,
    response: securityDetectSecretsResponse,
  },
  "security:filterEnvironment": {
    request: securityFilterEnvironmentRequest,
    response: securityFilterEnvironmentResponse,
  },
  "security:listCredentialKeys": {
    request: securityListCredentialKeysRequest,
    response: securityListCredentialKeysResponse,
  },
  "security:setCredential": {
    request: securitySetCredentialRequest,
    response: securitySetCredentialResponse,
  },
  "security:deleteCredential": {
    request: securityDeleteCredentialRequest,
    response: securityDeleteCredentialResponse,
  },
  "security:runAuditSuite": {
    request: securityRunAuditSuiteRequest,
    response: securityRunAuditSuiteResponse,
  },
  "audit:listEvents": {
    request: auditListEventsRequest,
    response: auditListEventsResponse,
  },
  "audit:getEvent": {
    request: auditGetEventRequest,
    response: auditGetEventResponse,
  },
  "audit:exportEvents": {
    request: auditExportEventsRequest,
    response: auditExportEventsResponse,
  },
  "audit:verifyChain": {
    request: auditVerifyChainRequest,
    response: auditVerifyChainResponse,
  },
  "telemetry:listTraces": {
    request: telemetryListTracesRequest,
    response: telemetryListTracesResponse,
  },
  "telemetry:getTrace": {
    request: telemetryGetTraceRequest,
    response: telemetryGetTraceResponse,
  },
  "telemetry:getMetricsSummary": {
    request: telemetryGetMetricsSummaryRequest,
    response: telemetryGetMetricsSummaryResponse,
  },
  "telemetry:exportTraces": {
    request: telemetryExportTracesRequest,
    response: telemetryExportTracesResponse,
  },
  "performance:runBenchmarks": {
    request: performanceRunBenchmarksRequest,
    response: performanceRunBenchmarksResponse,
  },
  "performance:getLatestReport": {
    request: performanceGetReportRequest,
    response: performanceGetReportResponse,
  },
  "agent:listAgents": {
    request: agentListAgentsRequest,
    response: agentListAgentsResponse,
  },
  "agent:createAgent": {
    request: agentCreateAgentRequest,
    response: agentCreateAgentResponse,
  },
  "agent:renameAgent": {
    request: agentRenameAgentRequest,
    response: agentRenameAgentResponse,
  },
  "agent:closeAgent": {
    request: agentCloseAgentRequest,
    response: agentCloseAgentResponse,
  },
  "agent:startRun": {
    request: agentStartRunRequest,
    response: agentStartRunResponse,
  },
  "agent:pauseRun": {
    request: agentPauseRunRequest,
    response: agentPauseRunResponse,
  },
  "agent:resumeRun": {
    request: agentResumeRunRequest,
    response: agentResumeRunResponse,
  },
  "agent:stopRun": {
    request: agentStopRunRequest,
    response: agentStopRunResponse,
  },
  "agent:approveToolCall": {
    request: agentApproveToolCallRequest,
    response: agentApproveToolCallResponse,
  },
  "agent:getRunHistory": {
    request: agentGetRunHistoryRequest,
    response: agentGetRunHistoryResponse,
  },
  "agent:redirectRun": {
    request: agentRedirectRunRequest,
    response: agentRedirectRunResponse,
  },
  "agent:getRunDetail": {
    request: agentGetRunDetailRequest,
    response: agentGetRunDetailResponse,
  },
  "intent:list": {
    request: intentListRequest,
    response: intentListResponse,
  },
  "claim:list": {
    request: claimListRequest,
    response: claimListResponse,
  },
  "dependency:create": {
    request: dependencyCreateRequest,
    response: dependencyCreateResponse,
  },
  "dependency:list": {
    request: dependencyListRequest,
    response: dependencyListResponse,
  },
  "dependency:traverseImpact": {
    request: dependencyTraverseImpactRequest,
    response: dependencyTraverseImpactResponse,
  },
  "conflict:list": {
    request: conflictListRequest,
    response: conflictListResponse,
  },
  "conflict:resolve": {
    request: conflictResolveRequest,
    response: conflictResolveResponse,
  },
  "verification:run": {
    request: verificationRunRequest,
    response: verificationRunResponse,
  },
  "verification:runGraph": {
    request: verificationRunGraphRequest,
    response: verificationRunGraphResponse,
  },
  "verification:recordHumanReview": {
    request: verificationRecordHumanReviewRequest,
    response: verificationRecordHumanReviewResponse,
  },
  "verification:getEvidence": {
    request: verificationGetEvidenceRequest,
    response: verificationGetEvidenceResponse,
  },
  "verification:getCacheStats": {
    request: verificationGetCacheStatsRequest,
    response: verificationGetCacheStatsResponse,
  },
  "verification:getLatest": {
    request: verificationGetLatestRequest,
    response: verificationGetLatestResponse,
  },
  "verification:list": {
    request: verificationListRequest,
    response: verificationListResponse,
  },
  "search:query": {
    request: searchQueryRequest,
    response: searchQueryResponse,
  },
  "search:getIndexingStatus": {
    request: searchGetIndexingStatusRequest,
    response: searchGetIndexingStatusResponse,
  },
  "workspace:listRecent": {
    request: workspaceListRecentRequest,
    response: workspaceListRecentResponse,
  },
  "app:exportSupportBundle": {
    request: appExportSupportBundleRequest,
    response: appExportSupportBundleResponse,
  },
  "app:getCrashReport": {
    request: appGetCrashReportRequest,
    response: appGetCrashReportResponse,
  },
  "toolchain:detect": {
    request: toolchainDetectRequest,
    response: toolchainDetectResponse,
  },
  "wsl:getStatus": {
    request: wslGetStatusRequest,
    response: wslGetStatusResponse,
  },
  "wsl:listDistros": {
    request: wslListDistrosRequest,
    response: wslListDistrosResponse,
  },
  "policy:get": {
    request: policyGetRequest,
    response: policyGetResponse,
  },
  "policy:updateProjectPolicy": {
    request: policyUpdateProjectPolicyRequest,
    response: policyUpdateProjectPolicyResponse,
  },
  "approval:list": {
    request: approvalListRequest,
    response: approvalListResponse,
  },
  "approval:decide": {
    request: approvalDecideRequest,
    response: approvalDecideResponse,
  },
  "permission:list": {
    request: permissionListRequest,
    response: permissionListResponse,
  },
  "permission:revoke": {
    request: permissionRevokeRequest,
    response: permissionRevokeResponse,
  },
  "brain:create": {
    request: brainCreateRequest,
    response: brainCreateResponse,
  },
  "brain:get": {
    request: brainGetRequest,
    response: brainGetResponse,
  },
  "brain:list": {
    request: brainListRequest,
    response: brainListResponse,
  },
  "brain:update": {
    request: brainUpdateRequest,
    response: brainUpdateResponse,
  },
  "brain:supersede": {
    request: brainSupersedeRequest,
    response: brainSupersedeResponse,
  },
  "brain:deprecate": {
    request: brainDeprecateRequest,
    response: brainDeprecateResponse,
  },
  "brain:checkContradictions": {
    request: brainCheckContradictionsRequest,
    response: brainCheckContradictionsResponse,
  },
  "provenance:record": {
    request: provenanceRecordRequest,
    response: provenanceRecordResponse,
  },
  "provenance:query": {
    request: provenanceQueryRequest,
    response: provenanceQueryResponse,
  },
  "provenance:getFileHistory": {
    request: provenanceGetFileHistoryRequest,
    response: provenanceGetFileHistoryResponse,
  },
  "provenance:getByCommit": {
    request: provenanceGetByCommitRequest,
    response: provenanceGetByCommitResponse,
  },
  "provenance:getStats": {
    request: provenanceGetStatsRequest,
    response: provenanceGetStatsResponse,
  },
  "model:getSettings": {
    request: modelGetSettingsRequest,
    response: modelGetSettingsResponse,
  },
  "model:updateSettings": {
    request: modelUpdateSettingsRequest,
    response: modelUpdateSettingsResponse,
  },
  "model:setApiKey": {
    request: modelSetApiKeyRequest,
    response: modelSetApiKeyResponse,
  },
  "model:clearApiKey": {
    request: modelClearApiKeyRequest,
    response: modelClearApiKeyResponse,
  },
  "model:testConnection": {
    request: modelTestConnectionRequest,
    response: modelTestConnectionResponse,
  },
  "model:listModels": {
    request: modelListModelsRequest,
    response: modelListModelsResponse,
  },
  "model:setAgentModel": {
    request: modelSetAgentModelRequest,
    response: modelSetAgentModelResponse,
  },
  "update:getState": {
    request: updateGetStateRequest,
    response: updateStateResponse,
  },
  "update:check": {
    request: updateCheckRequest,
    response: updateStateResponse,
  },
  "update:download": {
    request: updateDownloadRequest,
    response: updateStateResponse,
  },
  "update:restart": {
    request: updateRestartRequest,
    response: updateRestartResponse,
  },
  "update:cancelRestart": {
    request: updateCancelRestartRequest,
    response: updateStateResponse,
  },
  "update:updateSettings": {
    request: updateUpdateSettingsRequest,
    response: updateStateResponse,
  },
  "auth:getState": {
    request: z.object({}).optional(),
    response: authStateResponse,
  },
  "auth:signIn": {
    request: authSignInRequest,
    response: authStateResponse,
  },
  "auth:cancelSignIn": {
    request: z.object({}).optional(),
    response: authStateResponse,
  },
  "auth:signOut": {
    request: z.object({}).optional(),
    response: authStateResponse,
  },
  "auth:listSessions": {
    request: z.object({}).optional(),
    response: authSessionsResponse,
  },
  "auth:revokeSession": {
    request: authRevokeSessionRequest,
    response: authSessionsResponse,
  },
  /**
   * The signed-in person's own label for this device (opt-in, none by default), shown with
   * their presence to members of the shared projects they open. Never the hostname, an
   * address or a location.
   */
  "account:getDeviceLabel": {
    request: z.object({}).optional(),
    response: z.object({ label: z.string().nullable() }),
  },
  /** Plain text of at most 32 characters (trimmed, control characters removed); null or empty removes it. */
  "account:setDeviceLabel": {
    request: z.object({ label: z.string().max(32).nullable() }).strict(),
    response: z.object({ label: z.string().nullable() }),
  },
  "cloud:listProjects": {
    request: z.object({ refresh: z.boolean().optional() }).optional(),
    response: cloudListResponse,
  },
  "cloud:createProject": {
    request: z.object({ name: z.string().trim().min(1).max(120), description: z.string().trim().max(2000).optional() }),
    response: z.object({ projectId: z.string() }),
  },
  "cloud:getProject": {
    request: z.object({ projectId: cloudProjectIdSchema, sync: z.boolean().optional(), watch: z.boolean().optional() }),
    response: z.object({ detail: cloudProjectDetailSchema.nullable() }),
  },
  "cloud:createTask": {
    request: z.object({
      projectId: cloudProjectIdSchema,
      title: z.string().trim().min(1).max(300),
      description: z.string().max(20_000).optional(),
      priority: cloudTaskPrioritySchema.optional(),
      status: z.enum(["backlog", "ready"]).optional(),
    }),
    response: z.object({ taskId: z.string() }),
  },
  "cloud:updateTask": {
    request: z.object({
      projectId: cloudProjectIdSchema,
      taskId: cloudTaskIdSchema,
      patch: z
        .object({
          title: z.string().trim().min(1).max(300).optional(),
          description: z.string().max(20_000).nullable().optional(),
          priority: cloudTaskPrioritySchema.optional(),
          status: cloudTaskStatusSchema.optional(),
          blocked_reason: z.string().trim().min(1).max(1000).optional(),
        })
        .refine((p) => Object.keys(p).length > 0),
    }),
    response: z.object({ ok: z.literal(true) }),
  },
  "cloud:getPresence": {
    request: z.object({ projectId: cloudProjectIdSchema }),
    response: z.object({ status: cloudRealtimeStatusSchema, members: z.array(cloudPresenceMemberSchema) }),
  },
  /** The realtime channel's current state (the `cloud:realtimeStatus` event only reports changes). */
  "cloud:getRealtimeStatus": {
    request: z.object({}).optional(),
    response: z.object({ status: cloudRealtimeStatusSchema }),
  },
  "cloud:updatePresence": {
    request: z.object({
      projectId: cloudProjectIdSchema,
      status: z.enum(["active", "idle", "away"]),
      activeFile: z.string().max(500).nullable().optional(),
      cursor: z.object({ line: z.number().int().min(0), column: z.number().int().min(0) }).nullable().optional(),
    }),
    response: z.object({ ok: z.literal(true) }),
  },
  "collab:open": {
    request: z.object({ projectId: cloudProjectIdSchema, path: z.string().min(1).max(500) }),
    response: z.object({
      documentId: z.string(),
      created: z.boolean(),
      canEdit: z.boolean(),
      live: z.boolean(),
      /** Full local Yjs state, base64. */
      state: z.string(),
    }),
  },
  "collab:update": {
    request: z.object({ documentId: z.string().regex(/^doc_[0-9A-Z]{26}$/), update: z.string().max(1_500_000) }),
    response: z.object({ ok: z.literal(true) }),
  },
  "collab:close": {
    request: z.object({ documentId: z.string().regex(/^doc_[0-9A-Z]{26}$/) }),
    response: z.object({ ok: z.literal(true) }),
  },
  /**
   * "Use the file on disk for everyone": the person replaces an open shared document's text
   * with the file in their linked folder (read by the app, inside the folder only), as minimal
   * edits, so every collaborator converges on it. Sensitive files and secrets are refused.
   */
  "collab:useDiskVersion": {
    request: z.object({ documentId: z.string().regex(/^doc_[0-9A-Z]{26}$/), workspaceId: z.string().min(1).max(200) }),
    response: z.object({ replaced: z.boolean(), edits: z.number().int().nonnegative() }),
  },
  /** Slice 7: whether agents' changes travel between the project's devices; `null` = the server does not say. */
  "cloud:getSharing": {
    request: z.object({ projectId: cloudProjectIdSchema }),
    response: z.object({ sharing: z.object({ shareAgentChanges: z.boolean().nullable(), canChange: z.boolean() }) }),
  },
  /** Owners and admins turn sharing agents' changes on or off for the whole project. */
  "cloud:setSharing": {
    request: z.object({ projectId: cloudProjectIdSchema, enabled: z.boolean() }).strict(),
    response: z.object({ sharing: z.object({ shareAgentChanges: z.boolean().nullable(), canChange: z.boolean() }) }),
  },
  "cloud:listMembers": {
    request: z.object({ projectId: cloudProjectIdSchema }),
    response: z.object({ members: z.array(cloudMemberSchema) }),
  },
  "cloud:addMember": {
    request: z.object({ projectId: cloudProjectIdSchema, email: z.string().email().max(320), role: userRoleSchema }),
    response: z.object({ members: z.array(cloudMemberSchema) }),
  },
  /** Your pending invitations to shared projects. */
  "cloud:listInvitations": {
    request: z.object({}).optional(),
    response: z.object({ invitations: z.array(cloudInvitationSchema) }),
  },
  /** Accept (join the project) or decline an invitation. `projectId` is set when you joined. */
  "cloud:respondInvitation": {
    request: z.object({ invitationId: z.string().regex(/^inv_[0-9A-Z]{26}$/), accept: z.boolean() }).strict(),
    response: z.object({ projectId: z.string().nullable() }),
  },
  "cloud:removeMember": {
    request: z.object({ projectId: cloudProjectIdSchema, userId: z.string().regex(/^usr_[0-9A-Z]{26}$/) }),
    response: z.object({ members: z.array(cloudMemberSchema) }),
  },
  "cloud:linkWorkspace": {
    request: z.object({ projectId: cloudProjectIdSchema, workspaceId: z.string().min(1).max(200).nullable() }),
    response: z.object({ ok: z.literal(true) }),
  },
  "cloud:taskAction": {
    request: z.object({ projectId: cloudProjectIdSchema, taskId: cloudTaskIdSchema, action: z.enum(["claim", "complete"]) }),
    response: z.object({ ok: z.literal(true) }),
  },
  /**
   * Project files from a teammate: each teammate's latest shared project files (newest first),
   * what this linked folder last got from them, the person's own shared files, and how many
   * files this folder has (`localFiles`, counted up to 50: an empty folder is offered "Get files").
   */
  "team:listSnapshots": {
    request: z.object({ projectId: cloudProjectIdSchema, workspaceId: z.string().min(1).max(200) }).strict(),
    response: z.object({
      mine: teamSnapshotSchema.nullable(),
      teammates: z.array(teamSnapshotSchema.extend({ synced: teamSnapshotSyncedSchema.nullable() })),
      localFiles: z.number().int().nonnegative(),
    }),
  },
  /**
   * "Share my project files": publishes this linked folder's files for teammates (only changed
   * contents are uploaded). Never shared: secrets and sensitive files, files with this device's
   * paths, binaries, large files, `.git`, `.conflux`, build and dependency folders, `.gitignore`d
   * files; they are listed in `snapshot.withheld`. Progress: `team:snapshotProgress`.
   */
  "team:publishSnapshot": {
    request: z.object({ projectId: cloudProjectIdSchema, workspaceId: z.string().min(1).max(200) }).strict(),
    response: z.object({ snapshot: teamSnapshotSchema, uploaded: z.number().int().nonnegative(), unchanged: z.number().int().nonnegative() }),
  },
  /**
   * "Get project files from <name>": copies a teammate's shared files into this linked folder,
   * exactly (verified by sha256), never overwriting work here (a differing file is a conflict:
   * your version kept, theirs kept aside). Files that can run code are written only with
   * `confirmExecSensitive`; otherwise they come back in `needsConfirmation`. Progress:
   * `team:snapshotProgress`.
   */
  "team:importSnapshot": {
    request: z
      .object({
        projectId: cloudProjectIdSchema,
        workspaceId: z.string().min(1).max(200),
        snapshotId: z.string().regex(/^snp_[0-9A-Z]{26}$/),
        confirmExecSensitive: z.boolean().optional(),
      })
      .strict(),
    response: z.object({
      snapshotId: z.string(),
      from: teamSnapshotSchema,
      summary: teamSnapshotImportSummarySchema,
      files: z.array(z.object({ path: z.string(), outcome: teamChangeOutcomeSchema, reason: z.string().nullable(), execSensitive: z.boolean() })),
      needsConfirmation: z.array(z.string()),
      withheld: z.array(teamWithheldFileSchema),
      local: teamLocalApplySchema.nullable(),
    }),
  },
  /** Their version of a file that conflicted in this folder during an import (for Compare). Teammate content. */
  "team:getSnapshotFile": {
    request: z
      .object({
        projectId: cloudProjectIdSchema,
        workspaceId: z.string().min(1).max(200),
        snapshotId: z.string().regex(/^snp_[0-9A-Z]{26}$/),
        path: z.string().min(1).max(500),
      })
      .strict(),
    response: z.object({ path: z.string(), theirs: z.string(), execSensitive: z.boolean() }),
  },
  /** Every agent of a shared project across devices: runs, file claims, dependencies, ready work. */
  "team:getStatus": {
    request: z.object({ projectId: cloudProjectIdSchema }),
    response: z.object({ status: teamStatusSchema }),
  },
  /** A new shared work item (a backlog task; its subtasks are what agents take). */
  "team:createWorkItem": {
    request: z.object({ projectId: cloudProjectIdSchema, title: z.string().trim().min(1).max(300), description: z.string().max(20_000).optional() }).strict(),
    response: z.object({ task: teamTaskSchema }),
  },
  /** Subtasks of a work item, each waiting on tasks of the project (and optionally kept for one agent). */
  "team:addSubtasks": {
    request: z
      .object({
        projectId: cloudProjectIdSchema,
        parentTaskId: cloudTaskIdSchema,
        subtasks: z
          .array(
            z
              .object({
                title: z.string().trim().min(1).max(300),
                description: z.string().max(4000).optional(),
                dependsOn: z.array(cloudTaskIdSchema).max(10).optional(),
                assigneeAgentId: z.string().regex(/^agt_[0-9A-Z]{26}$/).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(10),
      })
      .strict(),
    response: z.object({ subtasks: z.array(teamTaskSchema) }),
  },
  /** A person's message to one agent, or to every agent on a work item. */
  /** A page of the project's team chat, oldest first: the newest, or the page before `before`. */
  "team:listChat": {
    request: z
      .object({ projectId: cloudProjectIdSchema, before: z.string().regex(/^cht_[0-9A-Z]{26}$/).optional(), limit: z.number().int().min(1).max(200).optional() })
      .strict(),
    response: z.object({ messages: z.array(teamChatMessageSchema), hasMore: z.boolean() }),
  },
  /** Posts to the project's team chat as the signed-in person (secret-redacted on the device). */
  "team:sendChat": {
    request: z.object({ projectId: cloudProjectIdSchema, text: z.string().trim().min(1).max(4000) }).strict(),
    response: z.object({ message: teamChatMessageSchema }),
  },
  "team:sendMessage": {
    request: z
      .object({
        projectId: cloudProjectIdSchema,
        text: z.string().trim().min(1).max(2000),
        workTaskId: cloudTaskIdSchema.optional(),
        toAgentId: z.string().regex(/^agt_[0-9A-Z]{26}$/).optional(),
      })
      .strict()
      .refine((r) => r.workTaskId || r.toAgentId, { message: "workTaskId or toAgentId is required" }),
    response: z.object({ message: teamMessageSchema }),
  },
  /** A teammate's changeset with its files, and how each file stands in this (linked) checkout. */
  "team:getChangeset": {
    request: z
      .object({ projectId: cloudProjectIdSchema, workspaceId: z.string().min(1).max(200), changesetId: z.string().regex(/^chs_[0-9A-Z]{26}$/) })
      .strict(),
    response: z.object({ changeset: teamChangesetSchema, files: z.array(teamChangesetFileSchema) }),
  },
  /**
   * A person applies a teammate's changeset to their own checkout (no agent): 3-way per file,
   * never overwriting local edits (a conflict keeps the local file). Files that can run code
   * are applied only with `confirmExecSensitive`; otherwise they come back in `needsConfirmation`.
   */
  "team:applyChanges": {
    request: z
      .object({
        projectId: cloudProjectIdSchema,
        workspaceId: z.string().min(1).max(200),
        changesetId: z.string().regex(/^chs_[0-9A-Z]{26}$/),
        confirmExecSensitive: z.boolean().optional(),
        /**
         * Automatic receive: applied on arrival without a click. Refused unless the person turned
         * it on for the project (`team:setAutoReceive`); files that can run code are never
         * applied this way (`confirmExecSensitive` is ignored; they come back in `needsConfirmation`).
         */
        auto: z.boolean().optional(),
      })
      .strict(),
    response: z.object({
      files: z.array(z.object({ path: z.string(), outcome: teamChangeOutcomeSchema, reason: z.string().nullable() })),
      needsConfirmation: z.array(z.string()),
      local: teamLocalApplySchema.nullable(),
    }),
  },
  /**
   * "Take theirs" for a file of a teammate's changeset that conflicted in this checkout: the
   * person writes the teammate's saved version over their file (inside the linked folder only;
   * never a sensitive file; the project policy and other agents' claims apply). A file that can
   * run code is written only with `confirmExecSensitive`, else `outcome` is `needs_confirmation`.
   */
  "team:takeTheirs": {
    request: z
      .object({
        projectId: cloudProjectIdSchema,
        workspaceId: z.string().min(1).max(200),
        /** A changeset (`chs_`) or a project files import (`snp_`). */
        changesetId: z.string().regex(/^(chs|snp)_[0-9A-Z]{26}$/),
        path: z.string().min(1).max(500),
        confirmExecSensitive: z.boolean().optional(),
      })
      .strict(),
    response: z.object({
      path: z.string(),
      outcome: z.enum(["applied", "needs_confirmation"]),
      local: teamLocalApplySchema.nullable(),
    }),
  },
  /**
   * Automatic receive of teammates' finished changes for one project, as this person decided on
   * this device: `ask` (not decided yet: ask once), `on` or `off`.
   */
  "team:getAutoReceive": {
    request: z.object({ projectId: cloudProjectIdSchema }).strict(),
    response: z.object({ mode: teamAutoReceiveModeSchema }),
  },
  /** Remembers the person's answer (reversible in settings; `ask` forgets it). Audited. */
  "team:setAutoReceive": {
    request: z.object({ projectId: cloudProjectIdSchema, mode: teamAutoReceiveModeSchema }).strict(),
    response: z.object({ mode: teamAutoReceiveModeSchema }),
  },
  /**
   * The editor's files with unsaved edits in the open workspace (project-relative, forward
   * slashes), replacing the previous report. Every apply of a teammate's changes treats them as
   * local edits: their version is kept aside as a conflict (`unsaved`), never written under the
   * buffer; take theirs / keep mine refuse until the file is saved or discarded.
   */
  "workspace:setUnsavedPaths": {
    request: z
      .object({
        workspaceId: z.string().min(1).max(200),
        paths: z.array(z.string().min(1).max(500)).max(500),
        /**
         * Optional: path -> sha256 (hex) of the buffer's text with LF line endings. A file whose
         * buffer already holds exactly the text an apply would write is written (nothing of the
         * person's is lost: a shared buffer the live edit reached first); any other text waits.
         */
        bufferSha256: z.record(z.string().min(1).max(500), z.string().regex(/^[0-9a-f]{64}$/)).optional(),
      })
      .strict(),
    response: z.object({ ok: z.literal(true) }),
  },
  /**
   * "Keep mine" for a file of a teammate's changeset that conflicted in this checkout: the
   * person keeps their own file. Nothing in the folder is written; the teammate's copy kept
   * aside is deleted and the file stops counting as a conflict (`local.conflicts` drops).
   * Refused while the file has unsaved edits.
   */
  "team:keepMine": {
    request: z
      .object({
        projectId: cloudProjectIdSchema,
        workspaceId: z.string().min(1).max(200),
        /** A changeset (`chs_`) or a project files import (`snp_`). */
        changesetId: z.string().regex(/^(chs|snp)_[0-9A-Z]{26}$/),
        path: z.string().min(1).max(500),
      })
      .strict(),
    response: z.object({
      path: z.string(),
      outcome: z.literal("kept_local"),
      local: teamLocalApplySchema.nullable(),
    }),
  },
  /**
   * "Create branch from work item": the work item's changesets, oldest first, as commits on a new
   * local branch (default `conflux/<title>-<id tail>`). The checkout, the index and the current
   * branch are untouched and nothing is pushed. Files that can run code are included only with
   * `confirmExecSensitive`; otherwise nothing is created and they come back in `needsConfirmation`.
   * `branch` is null when nothing was created.
   */
  "team:exportWorkBranch": {
    request: z
      .object({
        projectId: cloudProjectIdSchema,
        workspaceId: z.string().min(1).max(200),
        workTaskId: z.string().regex(/^task_[0-9A-Z]{26}$/),
        branchName: z.string().min(1).max(200).optional(),
        confirmExecSensitive: z.boolean().optional(),
      })
      .strict(),
    response: z.object({
      branch: z.string().nullable(),
      branchName: z.string(),
      base: z.string(),
      commits: z.array(z.object({ sha: z.string(), changesetId: z.string(), subject: z.string(), files: z.number().int().nonnegative() })),
      skipped: z.array(
        z.object({
          path: z.string(),
          changesetId: z.string(),
          reason: z.enum(["unsafe_path", "sensitive", "malformed", "link", "needs_confirmation", "git_refused"]),
        }),
      ),
      needsConfirmation: z.array(z.string()),
      expired: z.array(z.string()),
    }),
  },
} as const;

export type IpcChannelName = keyof typeof ipcChannels;

export type IpcRequest<TChannel extends IpcChannelName> = z.infer<
  (typeof ipcChannels)[TChannel]["request"]
>;

export type IpcResponse<TChannel extends IpcChannelName> = z.infer<
  (typeof ipcChannels)[TChannel]["response"]
>;

export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;
export type DirEntry = z.infer<typeof dirEntrySchema>;
export type EditorTab = z.infer<typeof editorTabSchema>;
export type EditorCursor = z.infer<typeof editorCursorSchema>;
export type EditorSelection = z.infer<typeof editorSelectionSchema>;
export type EditorPersistedState = z.infer<typeof editorPersistedStateSchema>;
export type TerminalSession = z.infer<typeof terminalSessionSchema>;
export type TerminalPersistedState = z.infer<typeof terminalPersistedStateSchema>;
export type ShellInfo = z.infer<typeof shellInfoSchema>;
export type GitFileStatus = z.infer<typeof gitFileStatusSchema>;
export type GitStatusResult = z.infer<typeof gitStatusResultSchema>;
export type GitBranchInfo = z.infer<typeof gitBranchInfoSchema>;
export type AgentRole = z.infer<typeof agentRoleSchema>;
export type AgentStatus = z.infer<typeof agentStatusSchema>;
export type Agent = z.infer<typeof agentSchema>;
export type AgentRunStatus = z.infer<typeof agentRunStatusSchema>;
export type AgentRun = z.infer<typeof agentRunSchema>;
export type AgentTask = z.infer<typeof agentTaskSchema>;
export type AgentToolCall = z.infer<typeof agentToolCallSchema>;
export type IntentStatus = z.infer<typeof intentStatusSchema>;
export type IntentPriority = z.infer<typeof intentPrioritySchema>;
export type IntentScope = z.infer<typeof intentScopeSchema>;
export type AgentIntent = z.infer<typeof agentIntentSchema>;
export type ClaimResourceType = z.infer<typeof claimResourceTypeSchema>;
export type ClaimStatus = z.infer<typeof claimStatusSchema>;
export type ClaimStrength = z.infer<typeof claimStrengthSchema>;
export type AgentClaim = z.infer<typeof agentClaimSchema>;
export type DependencyActorType = z.infer<typeof dependencyActorTypeSchema>;
export type DependencyStatus = z.infer<typeof dependencyStatusSchema>;
export type DependencySeverity = z.infer<typeof dependencySeveritySchema>;
export type TaskDependency = z.infer<typeof taskDependencySchema>;
export type ConflictType = z.infer<typeof conflictTypeSchema>;
export type ConflictStatus = z.infer<typeof conflictStatusSchema>;
export type SemanticConflict = z.infer<typeof semanticConflictSchema>;
export type VerificationStatus = z.infer<typeof verificationStatusSchema>;
export type VerificationTaskType = z.infer<typeof verificationTaskTypeSchema>;
export type VerificationJob = z.infer<typeof verificationJobSchema>;
export type DiagnosticSeverity = z.infer<typeof diagnosticSeveritySchema>;
export type DiagnosticEntry = z.infer<typeof diagnosticEntrySchema>;
export type SearchMatch = z.infer<typeof searchMatchSchema>;
export type ToolchainItem = z.infer<typeof toolchainItemSchema>;
export type WslDistro = z.infer<typeof wslDistroSchema>;
export type WslStatus = z.infer<typeof wslStatusSchema>;
export type DecisionState = z.infer<typeof decisionStateSchema>;
export type RiskClass = z.infer<typeof riskClassSchema>;
export type PolicyScope = z.infer<typeof policyScopeSchema>;
export type PolicyRule = z.infer<typeof policyRuleSchema>;
export type ProjectPolicy = z.infer<typeof projectPolicySchema>;
export type ApprovalStatus = z.infer<typeof approvalStatusSchema>;
export type ApprovalRecord = z.infer<typeof approvalRecordSchema>;
export type PersistentPermissionRecord = z.infer<typeof persistentPermissionRecordSchema>;
export type KnowledgeType = z.infer<typeof knowledgeTypeSchema>;
export type BrainSourceType = z.infer<typeof brainSourceTypeSchema>;
export type MemoryStatus = z.infer<typeof memoryStatusSchema>;
export type BrainMemory = z.infer<typeof brainMemorySchema>;
export type ContradictionReport = z.infer<typeof contradictionReportSchema>;
export type ProvenanceActorType = z.infer<typeof provenanceActorTypeSchema>;
export type ProvenanceTargetType = z.infer<typeof provenanceTargetTypeSchema>;
export type ProvenanceAction = z.infer<typeof provenanceActionSchema>;
export type ChangeProvenance = z.infer<typeof changeProvenanceSchema>;
export type VerificationGraphNode = z.infer<typeof verificationGraphNodeSchema>;
export type VerificationEvidence = z.infer<typeof verificationEvidenceSchema>;

export type GitRemoteProviderType = z.infer<typeof gitRemoteProviderTypeSchema>;
export type GitRemoteAuthType = z.infer<typeof gitRemoteAuthTypeSchema>;
export type GitRemoteConnectionStatus = z.infer<typeof gitRemoteConnectionStatusSchema>;
export type GitRemoteConnection = z.infer<typeof gitRemoteConnectionSchema>;
export type GitRemoteRepository = z.infer<typeof gitRemoteRepositorySchema>;
export type GitRemoteRepoLink = z.infer<typeof gitRemoteRepoLinkSchema>;
export type GitRemoteSyncResult = z.infer<typeof gitRemoteSyncResultSchema>;

export type IssueProviderType = z.infer<typeof issueProviderTypeSchema>;
export type IssueAuthType = z.infer<typeof issueAuthTypeSchema>;
export type IssueStatus = z.infer<typeof issueStatusSchema>;
export type IssuePriority = z.infer<typeof issuePrioritySchema>;
export type IssueSyncDirection = z.infer<typeof issueSyncDirectionSchema>;
export type IssueSyncStatus = z.infer<typeof issueSyncStatusSchema>;
export type IssueConnection = z.infer<typeof issueConnectionSchema>;
export type ExternalProject = z.infer<typeof externalProjectSchema>;
export type ExternalIssue = z.infer<typeof externalIssueSchema>;
export type ConfluxTask = z.infer<typeof confluxTaskSchema>;
export type ExternalIssueLink = z.infer<typeof externalIssueLinkSchema>;
export type IssueSyncResult = z.infer<typeof issueSyncResultSchema>;

export type CiProviderType = z.infer<typeof ciProviderTypeSchema>;
export type CiStatus = z.infer<typeof ciStatusSchema>;
export type CiJob = z.infer<typeof ciJobSchema>;
export type CiPipelineRun = z.infer<typeof ciPipelineRunSchema>;
export type CiLogChunk = z.infer<typeof ciLogChunkSchema>;

export type ObservabilityProviderType = z.infer<typeof observabilityProviderTypeSchema>;
export type IncidentSeverity = z.infer<typeof incidentSeveritySchema>;
export type IncidentStatus = z.infer<typeof incidentStatusSchema>;
export type ObservabilityConnection = z.infer<typeof observabilityConnectionSchema>;
export type ObservabilityIncident = z.infer<typeof observabilityIncidentSchema>;

export type CommunicationProviderType = z.infer<typeof communicationProviderTypeSchema>;
export type CommunicationEventType = z.infer<typeof communicationEventTypeSchema>;
export type CommunicationChannelStatus = z.infer<typeof communicationChannelStatusSchema>;
export type CommunicationChannel = z.infer<typeof communicationChannelSchema>;
export type CommunicationDispatchStatus = z.infer<typeof communicationDispatchStatusSchema>;
export type CommunicationDispatchLog = z.infer<typeof communicationDispatchLogSchema>;

export type DeploymentProviderType = z.infer<typeof deploymentProviderTypeSchema>;
export type DeploymentEnvironment = z.infer<typeof deploymentEnvironmentSchema>;
export type DeploymentStatus = z.infer<typeof deploymentStatusSchema>;
export type DeploymentApprovalStatus = z.infer<typeof deploymentApprovalStatusSchema>;
export type DeploymentConnection = z.infer<typeof deploymentConnectionSchema>;
export type DeploymentRecord = z.infer<typeof deploymentRecordSchema>;
export type DeploymentAuditLog = z.infer<typeof deploymentAuditLogSchema>;

export type McpTransportType = z.infer<typeof mcpTransportTypeSchema>;
export type McpServerStatus = z.infer<typeof mcpServerStatusSchema>;
export type McpHealthStatus = z.infer<typeof mcpHealthStatusSchema>;
export type McpAuditAction = z.infer<typeof mcpAuditActionSchema>;
export type McpToolDefinition = z.infer<typeof mcpToolDefinitionSchema>;
export type McpResourceDefinition = z.infer<typeof mcpResourceDefinitionSchema>;
export type McpPromptArgument = z.infer<typeof mcpPromptArgumentSchema>;
export type McpPromptDefinition = z.infer<typeof mcpPromptDefinitionSchema>;
export type McpCapabilityManifest = z.infer<typeof mcpCapabilityManifestSchema>;
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;
export type McpAuditLog = z.infer<typeof mcpAuditLogSchema>;

export type RemoteRunnerStatus = z.infer<typeof remoteRunnerStatusSchema>;
export type CapabilityLeaseStatus = z.infer<typeof capabilityLeaseStatusSchema>;
export type RemoteRunnerEnvironment = z.infer<typeof remoteRunnerEnvironmentSchema>;
export type RemoteRunner = z.infer<typeof remoteRunnerSchema>;
export type RemoteCapabilityLease = z.infer<typeof remoteCapabilityLeaseSchema>;
export type RemoteRunResult = z.infer<typeof remoteRunResultSchema>;





