import { z } from "zod";
import {
  agentRunSchema,
  agentTaskSchema,
  authStateSchema,
  cloudPresenceMemberSchema,
  cloudRealtimeStatusSchema,
  teamSnapshotProgressPhaseSchema,
  updateStateSchema,
  verificationJobSchema,
  verificationStatusSchema,
} from "./channels";

/**
 * One-way main -> renderer events, as opposed to the request/response
 * channels in `channels.ts`. Route-specific param validation already
 * happened in the main process before an event is sent; this schema is a
 * second, renderer-side check on the same untrusted-until-parsed boundary.
 */
const deepLinkReceivedPayload = z.object({
  route: z.string(),
  params: z.record(z.string()),
});

const workspaceFileChangedPayload = z.object({
  kind: z.enum(["created", "modified", "deleted"]),
  relativePath: z.string(),
  isDirectory: z.boolean(),
});

const terminalDataPayload = z.object({
  sessionId: z.string().min(1),
  data: z.string(),
});

const terminalExitPayload = z.object({
  sessionId: z.string().min(1),
  exitCode: z.number().int(),
});

export const agentEventDataSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("run.started"),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("thought.token"),
    text: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("tool.requested"),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    input: z.record(z.unknown()),
    risk: z.enum(["low", "medium", "high"]),
    requiresApproval: z.boolean(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("tool.executing"),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("tool.completed"),
    toolCallId: z.string().min(1),
    toolName: z.string().min(1),
    output: z.unknown().optional(),
    error: z.string().nullable().optional(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("file.changed"),
    path: z.string(),
    action: z.enum(["created", "modified", "deleted"]),
    timestamp: z.number().int().nonnegative(),
    /** Where a write changed the file: editor ranges in the new text (1-based, UTF-16 columns). */
    ranges: z
      .array(
        z.object({
          startLineNumber: z.number().int().positive(),
          startColumn: z.number().int().positive(),
          endLineNumber: z.number().int().positive(),
          endColumn: z.number().int().positive(),
        }),
      )
      .max(200)
      .optional(),
  }),
  z.object({
    type: z.literal("verification.started"),
    taskType: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("verification.completed"),
    status: verificationStatusSchema,
    output: z.string(),
    /** Which check ended (`typecheck`, `test`); one event per check that ran. */
    taskType: z.string().optional(),
    /**
     * False when the project has no such check: nothing ran and nothing was verified. Only
     * checks with `ran: true` may be named as verified.
     */
    ran: z.boolean().optional(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("run.completed"),
    summary: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("run.failed"),
    error: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("run.paused"),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("run.resumed"),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("run.stopped"),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("run.redirected"),
    instruction: z.string().min(1),
    source: z.enum(["human", "dependency"]).default("human"),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("intent.created"),
    intentId: z.string().min(1),
    goal: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("conflict.detected"),
    conflictId: z.string().min(1),
    conflictType: z.enum(["text", "ownership", "dependency", "semantic", "verification"]),
    resourceKey: z.string(),
    summary: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("approval.requested"),
    approvalId: z.string().min(1),
    toolName: z.string().min(1),
    parametersHash: z.string().min(1),
    riskClass: z.enum(["low", "medium", "high", "critical"]),
    expiresAt: z.number().int().nonnegative(),
    timestamp: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("approval.decided"),
    approvalId: z.string().min(1),
    decision: z.enum(["approved", "rejected"]),
    timestamp: z.number().int().nonnegative(),
  }),
  // Keep working: this completed run's agent took the next ready task of the shared project.
  // `run` and `task` are the new local run, which starts right after this event.
  z.object({
    type: z.literal("run.continued"),
    run: agentRunSchema,
    task: agentTaskSchema,
    sharedTaskId: z.string().regex(/^task_[0-9A-Z]{26}$/),
    step: z.number().int().positive(),
    maxSteps: z.number().int().positive(),
    /**
     * The agent had been waiting for blocked work and a team change woke it: milliseconds from
     * that change reaching this device to this run's start (monotonic clock). Absent when
     * nothing was measured; never estimated.
     */
    wokeAfterMs: z.number().int().nonnegative().optional(),
    timestamp: z.number().int().nonnegative(),
  }),
  // Keep working ended and the agent is idle (the message says why).
  z.object({
    type: z.literal("agent.idle"),
    reason: z.enum(["no_ready_task", "limit_reached", "stopped", "failed", "unavailable", "start_failed", "busy"]),
    message: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  // Live agent edits (team runs): the write went into the file's shared document, or could
  // not (the message says why). Not sent when nobody shares the file.
  z.object({
    type: z.literal("file.shared"),
    path: z.string(),
    outcome: z.enum(["shared", "skipped"]),
    message: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  // Shared work (team runs, slice 6): what the run got from teammates at its start: the work
  // item and the finished tasks it builds on (who did them, the files their runs changed).
  // Teammate text: display as text only.
  z.object({
    type: z.literal("team.context"),
    workItem: z.string().nullable(),
    upstream: z.array(z.object({ title: z.string(), by: z.string(), files: z.array(z.string()) })),
    timestamp: z.number().int().nonnegative(),
  }),
  // A message between agents: received (it reaches the model as untrusted teammate content)
  // or sent by this run's agent.
  z.object({
    type: z.literal("team.message"),
    direction: z.enum(["received", "sent"]),
    from: z.string(),
    to: z.string(),
    text: z.string(),
    timestamp: z.number().int().nonnegative(),
  }),
  // Keep working: nothing is ready yet; the agent waits for the tasks named (it says which).
  z.object({
    type: z.literal("agent.waiting"),
    message: z.string(),
    waitingFor: z.array(z.string()),
    /** The shared tasks it waits on. */
    waitingForTaskIds: z.array(z.string().regex(/^task_[0-9A-Z]{26}$/)).optional(),
    /** The shared tasks it takes once they are ready. */
    targetTaskIds: z.array(z.string().regex(/^task_[0-9A-Z]{26}$/)).optional(),
    timestamp: z.number().int().nonnegative(),
  }),
  // Code between devices (team runs, slice 7). `shared`: what this run uploaded for its
  // teammates (or why not); `received`: a teammate's changeset applied to this checkout before
  // the run started, or code that has not arrived. Paths and outcomes only; names are text.
  z.object({
    type: z.literal("team.changes"),
    direction: z.enum(["shared", "received"]),
    changesetId: z.string().nullable(),
    from: z.string(),
    message: z.string(),
    files: z
      .array(
        z.object({
          path: z.string(),
          outcome: z.enum(["applied", "merged", "already", "conflict", "refused", "withheld", "missing", "shared", "queued", "not_shared"]),
          reason: z.string().optional(),
        }),
      )
      .max(200),
    timestamp: z.number().int().nonnegative(),
  }),
  // The model provider waits before retrying a turn (a free tier's rate limit), or continues
  // the turn on its fallback model (`retryInMs` 0). Provider text: display as text only.
  z.object({
    type: z.literal("model.retrying"),
    message: z.string(),
    retryInMs: z.number().int().nonnegative(),
    timestamp: z.number().int().nonnegative(),
  }),
  // Auto chose the run's model at its start: the concrete provider and model, the tier, and
  // one sentence why. `offline`: no model could be used, so the run is on the offline mock.
  z.object({
    type: z.literal("model.selected"),
    provider: z.string().min(1),
    model: z.string().min(1),
    tier: z.enum(["strong", "fast"]),
    reason: z.string(),
    offline: z.boolean(),
    timestamp: z.number().int().nonnegative(),
  }),
]);

export type AgentEventData = z.infer<typeof agentEventDataSchema>;

const agentEventPayload = z.object({
  runId: z.string().min(1),
  agentId: z.string().min(1),
  data: agentEventDataSchema,
});

const verificationStatusChangedPayload = z.object({
  workspaceId: z.string().min(1),
  job: verificationJobSchema,
});

export const ipcEvents = {
  "deepLink:received": {
    payload: deepLinkReceivedPayload,
  },
  "workspace:fileChanged": {
    payload: workspaceFileChangedPayload,
  },
  "terminal:data": {
    payload: terminalDataPayload,
  },
  "terminal:exit": {
    payload: terminalExitPayload,
  },
  "agent:event": {
    payload: agentEventPayload,
  },
  "verification:statusChanged": {
    payload: verificationStatusChangedPayload,
  },
  "update:stateChanged": {
    payload: z.object({ state: updateStateSchema }),
  },
  "auth:stateChanged": {
    payload: z.object({ state: authStateSchema }),
  },
  "collab:remote": {
    payload: z.object({
      documentId: z.string(),
      update: z.string(),
      /** The agent that made this change (a server agent id and its owner). A claim to check
       * against the team registry, not an identity on its own. */
      agent: z
        .object({ agentId: z.string().regex(/^agt_[0-9A-Z]{26}$/), userId: z.string().regex(/^usr_[0-9A-Z]{26}$/) })
        .optional(),
    }),
  },
  "collab:status": {
    payload: z.object({ documentId: z.string(), live: z.boolean(), canEdit: z.boolean() }),
  },
  "cloud:presence": {
    payload: z.object({ projectId: z.string(), members: z.array(cloudPresenceMemberSchema) }),
  },
  "cloud:realtimeStatus": {
    payload: z.object({ status: cloudRealtimeStatusSchema }),
  },
  "cloud:changed": {
    payload: z.object({
      projectId: z.string().nullable(),
      kind: z.enum(["projects", "project", "tasks", "sync", "conflict"]),
      message: z.string().optional(),
    }),
  },
  /**
   * Agents, runs, claims or dependencies of a shared project changed: refetch `team:getStatus`.
   * `verified`: tasks just completed whose run reported the checks it ran (G8), for the status
   * bar's "#n verified" (only when every check that ran passed).
   */
  "team:changed": {
    payload: z.object({
      projectId: z.string(),
      eventTypes: z.array(z.string()),
      verified: z
        .array(
          z.object({
            taskId: z.string().max(80),
            checks: z.array(z.object({ taskType: z.enum(["typecheck", "test", "lint", "build"]), passed: z.boolean() })).min(1).max(8),
          }),
        )
        .max(20)
        .optional(),
      /** A teammate shared (or updated) their project files (`snapshot.published`). */
      snapshots: z
        .array(z.object({ snapshotId: z.string().regex(/^snp_[0-9A-Z]{26}$/), authorUserId: z.string().max(40) }))
        .max(20)
        .optional(),
    }),
  },
  /** A teammate wrote in a shared project's team chat: fetch `team:listChat` (only the id goes out). */
  "team:chatChanged": {
    payload: z.object({ projectId: z.string() }),
  },
  /** Progress of sharing this folder's project files, or of copying a teammate's. */
  "team:snapshotProgress": {
    payload: z.object({
      projectId: z.string(),
      operation: z.enum(["publish", "import"]),
      phase: teamSnapshotProgressPhaseSchema,
      done: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    }),
  },
} as const;

export type IpcEventName = keyof typeof ipcEvents;

export type IpcEventPayload<TEvent extends IpcEventName> = z.infer<
  (typeof ipcEvents)[TEvent]["payload"]
>;
