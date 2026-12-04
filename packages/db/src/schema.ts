import { bigint, bigserial, boolean, customType, integer, jsonb, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

/**
 * Typed table definitions for queries. The source of truth for DDL is the explicit SQL
 * in `../migrations` (database.md #78); `schema.int.test.ts` checks that every column
 * declared here exists in a migrated database.
 */

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const users = pgTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull(),
  displayName: text("display_name").notNull(),
  avatarUrl: text("avatar_url"),
  status: text("status").$type<"active" | "suspended" | "deleted">().notNull().default("active"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  lastLoginAt: ts("last_login_at"),
});

export const userIdentities = pgTable("user_identities", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  issuer: text("issuer").notNull(),
  subject: text("subject").notNull(),
  email: text("email"),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastLoginAt: ts("last_login_at"),
});

export const authSessions = pgTable("auth_sessions", {
  id: text("id").primaryKey(),
  userId: text("user_id").notNull(),
  deviceId: text("device_id").notNull(),
  deviceName: text("device_name"),
  clientVersion: text("client_version"),
  refreshTokenHash: text("refresh_token_hash").notNull(),
  tokenFamilyId: text("token_family_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
  idleExpiresAt: ts("idle_expires_at").notNull(),
  expiresAt: ts("expires_at").notNull(),
  revokedAt: ts("revoked_at"),
  revokedReason: text("revoked_reason"),
});

export const authRefreshTokenHistory = pgTable("auth_refresh_token_history", {
  tokenHash: text("token_hash").primaryKey(),
  sessionId: text("session_id").notNull(),
  rotatedAt: ts("rotated_at").notNull().defaultNow(),
});

export const organizations = pgTable("organizations", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  externalIdpOrgId: text("external_idp_org_id"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export type MemberRole = "member" | "developer" | "reviewer" | "maintainer" | "admin" | "owner";
export type MemberStatus = "active" | "suspended" | "invited";

export const memberships = pgTable(
  "memberships",
  {
    organizationId: text("organization_id").notNull(),
    userId: text("user_id").notNull(),
    role: text("role").$type<MemberRole>().notNull(),
    status: text("status").$type<MemberStatus>().notNull().default("active"),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.userId] })],
);

export const projects = pgTable("projects", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  name: text("name").notNull(),
  slug: text("slug").notNull(),
  description: text("description"),
  status: text("status").$type<"active" | "archived">().notNull().default("active"),
  defaultBranch: text("default_branch"),
  /** Share agents' changes between devices (0007, slice 7). Owners and admins change it. */
  shareAgentChanges: boolean("share_agent_changes").notNull().default(true),
  eventSequence: bigint("event_sequence", { mode: "number" }).notNull().default(0),
  version: integer("version").notNull().default(1),
  createdBy: text("created_by").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  archivedAt: ts("archived_at"),
});

export const projectMembers = pgTable(
  "project_members",
  {
    projectId: text("project_id").notNull(),
    userId: text("user_id").notNull(),
    organizationId: text("organization_id").notNull(),
    role: text("role").$type<MemberRole>().notNull(),
    status: text("status").$type<MemberStatus>().notNull().default("active"),
    version: integer("version").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.userId] })],
);

export type TaskStatus = "backlog" | "ready" | "in_progress" | "blocked" | "in_review" | "verifying" | "done" | "cancelled";
export type TaskPriority = "low" | "medium" | "high" | "urgent";
export type ActorType = "human" | "agent" | "system";

export const tasks = pgTable("tasks", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  parentTaskId: text("parent_task_id"),
  title: text("title").notNull(),
  description: text("description"),
  status: text("status").$type<TaskStatus>().notNull().default("backlog"),
  priority: text("priority").$type<TaskPriority>().notNull().default("medium"),
  ownerUserId: text("owner_user_id"),
  assignedActorType: text("assigned_actor_type").$type<"human" | "agent">(),
  assignedActorId: text("assigned_actor_id"),
  intentId: text("intent_id"),
  claimId: text("claim_id"),
  blockedReason: text("blocked_reason"),
  /** Agent capabilities doing the task takes (0008); empty = any agent. */
  requiredCapabilities: text("required_capabilities").array().notNull().default(sql`'{}'::text[]`),
  createdByType: text("created_by_type").$type<ActorType>().notNull(),
  createdById: text("created_by_id").notNull(),
  version: integer("version").notNull().default(1),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  completedAt: ts("completed_at"),
});

export const projectEvents = pgTable(
  "project_events",
  {
    projectId: text("project_id").notNull(),
    sequence: bigint("sequence", { mode: "number" }).notNull(),
    eventId: text("event_id").notNull(),
    organizationId: text("organization_id").notNull(),
    eventType: text("event_type").notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    actorType: text("actor_type").$type<ActorType>().notNull(),
    actorId: text("actor_id").notNull(),
    causationId: text("causation_id"),
    correlationId: text("correlation_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.sequence] })],
);

export const outbox = pgTable("outbox", {
  id: bigserial("id", { mode: "number" }).primaryKey(),
  eventId: text("event_id").notNull(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  sequence: bigint("sequence", { mode: "number" }).notNull(),
  subject: text("subject").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  attempts: integer("attempts").notNull().default(0),
  lastError: text("last_error"),
  publishedAt: ts("published_at"),
});

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    actorId: text("actor_id").notNull(),
    key: text("key").notNull(),
    organizationId: text("organization_id"),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status").notNull(),
    responseBody: jsonb("response_body").$type<unknown>().notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.actorId, t.key] })],
);

export const activityItems = pgTable("activity_items", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  eventId: text("event_id").notNull(),
  sequence: bigint("sequence", { mode: "number" }).notNull(),
  actorType: text("actor_type").$type<ActorType>().notNull(),
  actorId: text("actor_id").notNull(),
  type: text("type").notNull(),
  resourceType: text("resource_type").notNull(),
  resourceId: text("resource_id").notNull(),
  taskId: text("task_id"),
  summary: text("summary").notNull(),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const auditLogs = pgTable("audit_logs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id"),
  actorType: text("actor_type").notNull(),
  actorId: text("actor_id").notNull(),
  action: text("action").notNull(),
  resourceType: text("resource_type").notNull(),
  resourceId: text("resource_id"),
  status: text("status").$type<"success" | "denied" | "failure">().notNull(),
  requestId: text("request_id"),
  ipHash: text("ip_hash"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: ts("created_at").notNull().defaultNow(),
});

const bytea = customType<{ data: Uint8Array; driverData: Buffer }>({
  dataType: () => "bytea",
  toDriver: (value) => Buffer.from(value),
  fromDriver: (value) => new Uint8Array(value),
});

export const collabDocuments = pgTable("collab_documents", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  path: text("path").notNull(),
  createdBy: text("created_by").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const collabDocumentUpdates = pgTable(
  "collab_document_updates",
  {
    documentId: text("document_id").notNull(),
    seq: bigserial("seq", { mode: "number" }).notNull(),
    organizationId: text("organization_id").notNull(),
    update: bytea("update").notNull(),
    actorId: text("actor_id").notNull(),
    isSnapshot: boolean("is_snapshot").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.documentId, t.seq] })],
);

// ---------------------------------------------------------------- agent coordination (0004)

/** `verifying`: a run checking its work (typecheck, tests); live and holding its claims like `working`. */
export type AgentStatus = "idle" | "working" | "waiting" | "verifying" | "blocked" | "offline";
export type AgentRunStatus = "running" | "completed" | "failed" | "cancelled" | "handed_off" | "abandoned";

export const agents = pgTable("agents", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  ownerUserId: text("owner_user_id").notNull(),
  deviceId: text("device_id").notNull(),
  clientAgentId: text("client_agent_id").notNull(),
  name: text("name").notNull(),
  role: text("role").notNull(),
  /** Capabilities the device declared for the agent (0008); null = not declared (matches any task). */
  capabilities: text("capabilities").array(),
  status: text("status").$type<AgentStatus>().notNull().default("idle"),
  currentTaskId: text("current_task_id"),
  currentRunId: text("current_run_id"),
  /** While waiting (keep working): the task it takes once what that task waits on is done (0012). */
  waitingTaskId: text("waiting_task_id"),
  lastHeartbeatAt: ts("last_heartbeat_at").notNull().defaultNow(),
  version: integer("version").notNull().default(1),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const agentRuns = pgTable("agent_runs", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  agentId: text("agent_id").notNull(),
  taskId: text("task_id").notNull(),
  status: text("status").$type<AgentRunStatus>().notNull().default("running"),
  summary: text("summary"),
  handoffNote: text("handoff_note"),
  failureMessage: text("failure_message"),
  continuesRunId: text("continues_run_id"),
  startedAt: ts("started_at").notNull().defaultNow(),
  endedAt: ts("ended_at"),
});

export const claims = pgTable("claims", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  actorType: text("actor_type").$type<ActorType>().notNull(),
  actorId: text("actor_id").notNull(),
  ownerUserId: text("owner_user_id").notNull(),
  runId: text("run_id"),
  taskId: text("task_id"),
  resourceType: text("resource_type").$type<"file">().notNull(),
  resourceKey: text("resource_key").notNull(),
  status: text("status").$type<"active" | "released" | "expired">().notNull().default("active"),
  expiresAt: ts("expires_at").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const dependencies = pgTable("dependencies", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  sourceType: text("source_type").$type<"task">().notNull(),
  sourceId: text("source_id").notNull(),
  targetType: text("target_type").$type<"task">().notNull(),
  targetId: text("target_id").notNull(),
  dependencyType: text("dependency_type").notNull().default("blocks"),
  status: text("status").$type<"pending" | "satisfied">().notNull().default("pending"),
  createdByType: text("created_by_type").$type<ActorType>().notNull(),
  createdById: text("created_by_id").notNull(),
  detectedAt: ts("detected_at").notNull().defaultNow(),
  resolvedAt: ts("resolved_at"),
});

// ---------------------------------------------------------------- shared work (0006)

export type AgentMessageType = "note" | "question" | "answer" | "dependency_notice";

/** Notes between agents (and from people to agents) about one piece of work. Teammate data. */
export const agentMessages = pgTable("agent_messages", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  fromType: text("from_type").$type<"agent" | "human">().notNull(),
  fromAgentId: text("from_agent_id"),
  fromUserId: text("from_user_id").notNull(),
  toAgentId: text("to_agent_id"),
  workTaskId: text("work_task_id"),
  taskId: text("task_id"),
  runId: text("run_id"),
  messageType: text("message_type").$type<AgentMessageType>().notNull().default("note"),
  body: text("body").notNull(),
  deliveredAt: ts("delivered_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

// ---------------------------------------------------------------- changesets between devices (0007)

export type ChangesetKind = "complete" | "partial";
export type ChangesetFileOp = "create" | "modify" | "delete";
export interface WithheldFile {
  path: string;
  reason: string;
}

/** What one agent run changed, uploaded by its device for teammates' devices. Teammate data. */
export const runChangesets = pgTable("run_changesets", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  runId: text("run_id").notNull(),
  taskId: text("task_id").notNull(),
  agentId: text("agent_id").notNull(),
  ownerUserId: text("owner_user_id").notNull(),
  workTaskId: text("work_task_id"),
  kind: text("kind").$type<ChangesetKind>().notNull(),
  fileCount: integer("file_count").notNull(),
  totalBytes: integer("total_bytes").notNull(),
  baseCommit: text("base_commit"),
  withheld: jsonb("withheld").$type<WithheldFile[]>().notNull().default([]),
  storageProvider: text("storage_provider").notNull().default("pg"),
  createdAt: ts("created_at").notNull().defaultNow(),
  expiresAt: ts("expires_at"),
});

/** One file of a changeset: gzip-compressed UTF-8 text before and after the run. */
export const runChangesetFiles = pgTable(
  "run_changeset_files",
  {
    changesetId: text("changeset_id").notNull(),
    organizationId: text("organization_id").notNull(),
    path: text("path").notNull(),
    op: text("op").$type<ChangesetFileOp>().notNull(),
    baseSha256: text("base_sha256"),
    baseText: bytea("base_text"),
    afterSha256: text("after_sha256"),
    afterText: bytea("after_text"),
    size: integer("size").notNull(),
    execSensitive: boolean("exec_sensitive").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.changesetId, t.path] })],
);

/** A file's contents in a project's snapshot store, addressed by sha256 (gzip-compressed UTF-8). Teammate data. */
export const projectSnapshotBlobs = pgTable(
  "project_snapshot_blobs",
  {
    organizationId: text("organization_id").notNull(),
    projectId: text("project_id").notNull(),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    content: bytea("content").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.sha256] })],
);

/** A member's published snapshot of their project folder (manifest in project_snapshot_files). */
export const projectSnapshots = pgTable("project_snapshots", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  authorUserId: text("author_user_id").notNull(),
  fileCount: integer("file_count").notNull(),
  totalBytes: bigint("total_bytes", { mode: "number" }).notNull(),
  withheld: jsonb("withheld").$type<WithheldFile[]>().notNull().default([]),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** One file of a snapshot's manifest. */
export const projectSnapshotFiles = pgTable(
  "project_snapshot_files",
  {
    snapshotId: text("snapshot_id").notNull(),
    organizationId: text("organization_id").notNull(),
    projectId: text("project_id").notNull(),
    path: text("path").notNull(),
    sha256: text("sha256").notNull(),
    size: integer("size").notNull(),
    execSensitive: boolean("exec_sensitive").notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.snapshotId, t.path] })],
);

// ---------------------------------------------------------------- team chat (0014)

/** A person's message in a shared project's team chat (teammate data; never given to agents). */
export const chatMessages = pgTable("chat_messages", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  authorUserId: text("author_user_id").notNull(),
  body: text("body").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

// ---------------------------------------------------------------- project invitations (0015)

/** A pending invitation to a shared project: the invitee joins only by accepting it. */
export const projectInvitations = pgTable("project_invitations", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull(),
  projectId: text("project_id").notNull(),
  inviteeUserId: text("invitee_user_id").notNull(),
  role: text("role").$type<MemberRole>().notNull(),
  invitedBy: text("invited_by").notNull(),
  projectName: text("project_name").notNull(),
  inviterName: text("inviter_name").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  expiresAt: ts("expires_at").notNull(),
});
