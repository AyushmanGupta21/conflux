import type { FastifyInstance } from "fastify";
import { readIdempotencyKey, requestHash, withIdempotency } from "../idempotency";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, asc, desc, eq, inArray, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  agentRuns,
  agents,
  claims,
  dependencies,
  newId,
  tasks,
  users,
  type Database,
  type Tx,
} from "@conflux/db";
import { requireProjectAccess, requireTenant, withTenant, type Tenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { queueEvent, type Actor } from "../events/eventStore";
import { canTransition, taskDto } from "../tasks/taskRoutes";
import { agentCanDo, agentCapabilitiesSchema, missingCapabilities, notFailedRecentlyBy } from "./capabilities";
import { waitingOn, workContext } from "./work";

/**
 * Shared agent coordination (docs/plans/multi-device-agents.md; api.md #17-#23).
 *
 * Agents run on each member's device. This API is the coordination state every device
 * shares: the agent registry, runs (with handoff notes), file claims and task
 * dependencies. Liveness is evaluated lazily inside tenant transactions — an agent whose
 * heartbeat is older than AGENT_STALE_MS is offline, its claims stop counting, and its
 * unfinished run is turned into a handoff the next time any agent asks for work.
 */
export const AGENT_STALE_MS = 90_000;
export const CLAIM_TTL_MS = 120_000;

export type ProjectRow = { id: string; organizationId: string; status: string };
export type AgentRow = typeof agents.$inferSelect;
export type RunRow = typeof agentRuns.$inferSelect;
type TaskRow = typeof tasks.$inferSelect;

const projectId = z.string().regex(/^proj_[0-9A-Z]{26}$/);
export const agentId = z.string().regex(/^agt_[0-9A-Z]{26}$/);
export const runId = z.string().regex(/^run_[0-9A-Z]{26}$/);
export const taskId = z.string().regex(/^task_[0-9A-Z]{26}$/);
export const projectParams = z.object({ projectId });
export const agentParams = projectParams.extend({ agentId });
const runParams = projectParams.extend({ runId });
const claimParams = projectParams.extend({ claimId: z.string().regex(/^clm_[0-9A-Z]{26}$/) });
const dependencyParams = projectParams.extend({ dependencyId: z.string().regex(/^dep_[0-9A-Z]{26}$/) });
const opaque = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const note = z.string().trim().max(4000);
/** Project-relative path only; never an absolute local path (security.md #73). */
export const relativePath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .transform((p) => p.replace(/\\/g, "/").replace(/^\.\/+/, ""))
  .refine((p) => !/^([a-zA-Z]:\/|\/)/.test(p) && !p.split("/").some((s) => s === ".." || s === ""), "must be project-relative");

const registerBody = z.object({
  client_agent_id: opaque,
  device_id: opaque,
  name: z.string().trim().min(1).max(80),
  role: z.string().trim().min(1).max(40),
  /**
   * Slice 8: the agent's capabilities on its device (`fs:read`, `fs:write`, `exec:run`, ...).
   * Omitted: unchanged (a new agent then has none declared and matches every task).
   */
  capabilities: agentCapabilitiesSchema.optional(),
});
const heartbeatBody = z.object({
  /** Latest progress, kept on the run so a handoff carries it even if the device dies. */
  progress_note: note.optional(),
  /** `verifying`: the run is checking its work (typecheck, tests); live and holding its claims like `working`. */
  status: z.enum(["working", "waiting", "verifying", "blocked"]).optional(),
});
const startRunBody = z
  .object({
    agent_id: agentId,
    task_id: taskId.optional(),
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().max(20_000).optional(),
  })
  .refine((b) => b.task_id || b.title, { message: "task_id or title is required" });
/**
 * The checks the run's device ran before finishing (G8: the project's typecheck and tests, each
 * only when the project has it) and whether each passed. Carried to teammates on
 * `task.completed`, so their status bars can say "#n verified" only when every check that ran
 * passed. The device's own report, like the run's outcome; never a check that did not run.
 */
const runChecks = z
  .array(z.object({ task_type: z.enum(["typecheck", "test", "lint", "build"]), passed: z.boolean() }).strict())
  .max(8);
const finishBody = z.object({
  outcome: z.enum(["completed", "failed", "cancelled", "handoff"]),
  summary: note.optional(),
  handoff_note: note.optional(),
  checks: runChecks.optional(),
});
const listRunsQuery = z.object({
  status: z.enum(["running", "completed", "failed", "cancelled", "handed_off", "abandoned"]).optional(),
  task_id: taskId.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
const claimBody = z.object({ agent_id: agentId, run_id: runId, resource_type: z.literal("file"), resource_key: relativePath });
const dependencyBody = z.object({
  /** The task that waits. */
  source_task_id: taskId,
  /** The task it waits on. */
  target_task_id: taskId,
  dependency_type: z.enum(["blocks", "consumes"]).default("blocks"),
  /** Set when an agent declares the dependency (it must be the caller's agent). */
  agent_id: agentId.optional(),
});

// ---------------------------------------------------------------- DTOs

export function isAgentLive(agent: Pick<AgentRow, "lastHeartbeatAt">, now = Date.now()): boolean {
  return now - agent.lastHeartbeatAt.getTime() <= AGENT_STALE_MS;
}

function agentDto(a: AgentRow, ownerName: string | null, now = Date.now()) {
  const live = isAgentLive(a, now);
  return {
    agent_id: a.id,
    name: a.name,
    role: a.role,
    capabilities: a.capabilities,
    owner: { user_id: a.ownerUserId, display_name: ownerName },
    device_id: a.deviceId,
    client_agent_id: a.clientAgentId,
    status: live ? a.status : "offline",
    online: live,
    current_task_id: a.currentTaskId,
    current_run_id: a.currentRunId,
    // G6: what a waiting agent will take once it is ready (null unless live and waiting).
    waiting_task_id: live && a.status === "waiting" ? a.waitingTaskId : null,
    last_heartbeat_at: a.lastHeartbeatAt.toISOString(),
    created_at: a.createdAt.toISOString(),
  };
}

function runDto(r: RunRow) {
  return {
    run_id: r.id,
    agent_id: r.agentId,
    task_id: r.taskId,
    status: r.status,
    summary: r.summary,
    handoff_note: r.handoffNote,
    failure_message: r.failureMessage,
    continues_run_id: r.continuesRunId,
    started_at: r.startedAt.toISOString(),
    ended_at: r.endedAt?.toISOString() ?? null,
  };
}

export function dependencyDto(d: typeof dependencies.$inferSelect, targetStatus: string | null) {
  return {
    dependency_id: d.id,
    source: { type: d.sourceType, id: d.sourceId },
    target: { type: d.targetType, id: d.targetId },
    dependency_type: d.dependencyType,
    // A dependency stops blocking once its target is done, or someone resolves it by hand.
    status: d.status === "satisfied" || targetStatus === "done" ? "satisfied" : "pending",
    target_status: targetStatus,
    detected_at: d.detectedAt.toISOString(),
    resolved_at: d.resolvedAt?.toISOString() ?? null,
  };
}

// ---------------------------------------------------------------- list queries
// Shared by the list routes and the combined Team view (`GET .../team/view`), so both
// return exactly the same rows, filters, ordering and DTOs. The caller has already
// checked project access inside the same tenant transaction.

/** The project's agents, oldest first (`GET /agents`). */
export async function listAgentDtos(tx: Tx, projectId: string) {
  const rows = await tx
    .select({ agent: agents, ownerName: users.displayName })
    .from(agents)
    .leftJoin(users, eq(users.id, agents.ownerUserId))
    .where(eq(agents.projectId, projectId))
    .orderBy(asc(agents.createdAt));
  const now = Date.now();
  return rows.map((row) => agentDto(row.agent, row.ownerName, now));
}

export type ListRunsQuery = z.infer<typeof listRunsQuery>;

/** The project's runs, newest first (`GET /agent-runs`). */
export async function listRunDtos(tx: Tx, projectId: string, q: { status?: ListRunsQuery["status"]; task_id?: string | undefined; limit: number }) {
  const filters: SQL[] = [eq(agentRuns.projectId, projectId)];
  if (q.status) filters.push(eq(agentRuns.status, q.status));
  if (q.task_id) filters.push(eq(agentRuns.taskId, q.task_id));
  const rows = await tx.select().from(agentRuns).where(and(...filters)).orderBy(desc(agentRuns.startedAt)).limit(q.limit);
  return rows.map(runDto);
}

/** Active, unexpired file claims held by live agents, by path (`GET /claims`). */
export async function listClaimDtos(tx: Tx, projectId: string) {
  const rows = await tx
    .select({ claim: claims, agent: agents, taskTitle: tasks.title })
    .from(claims)
    .innerJoin(agents, eq(agents.id, claims.actorId))
    .leftJoin(tasks, eq(tasks.id, claims.taskId))
    .where(and(eq(claims.projectId, projectId), eq(claims.status, "active"), sql`${claims.expiresAt} > now()`))
    .orderBy(asc(claims.resourceKey));
  const now = Date.now();
  return rows
    .filter((row) => isAgentLive(row.agent, now))
    .map((row) => ({
      claim_id: row.claim.id,
      resource_type: row.claim.resourceType,
      resource_key: row.claim.resourceKey,
      agent: { agent_id: row.agent.id, name: row.agent.name, owner_user_id: row.agent.ownerUserId },
      run_id: row.claim.runId,
      task: row.claim.taskId ? { task_id: row.claim.taskId, title: row.taskTitle } : null,
      expires_at: row.claim.expiresAt.toISOString(),
    }));
}

/** The project's dependencies, oldest first (`GET /dependencies`). */
export async function listDependencyDtos(tx: Tx, projectId: string) {
  const rows = await tx
    .select({ dep: dependencies, targetStatus: tasks.status })
    .from(dependencies)
    .leftJoin(tasks, eq(tasks.id, dependencies.targetId))
    .where(eq(dependencies.projectId, projectId))
    .orderBy(asc(dependencies.detectedAt));
  return rows.map((row) => dependencyDto(row.dep, row.targetStatus));
}

export const agentActor = (a: AgentRow): Actor => ({ type: "agent", id: a.id });
export const humanActor = (t: Tenant): Actor => ({ type: "human", id: t.userId });

// ---------------------------------------------------------------- shared helpers

export async function loadOwnAgent(tx: Tx, tenant: Tenant, project: ProjectRow, id: string, lock = true): Promise<AgentRow> {
  const q = tx.select().from(agents).where(and(eq(agents.id, id), eq(agents.projectId, project.id))).limit(1);
  const [agent] = lock ? await q.for("update") : await q;
  if (!agent) throw new ApiError("NOT_FOUND");
  // Agents act for the member who runs them; nobody else may drive them.
  if (agent.ownerUserId !== tenant.userId) throw new ApiError("FORBIDDEN", "This agent belongs to another member.");
  return agent;
}

export async function lockTask(tx: Tx, project: ProjectRow, id: string): Promise<TaskRow> {
  const [task] = await tx.select().from(tasks).where(and(eq(tasks.id, id), eq(tasks.projectId, project.id))).for("update").limit(1);
  if (!task) throw new ApiError("NOT_FOUND", "The task does not exist in this project.");
  return task;
}

async function updateTask(tx: Tx, task: TaskRow, changes: Partial<TaskRow>): Promise<TaskRow> {
  const [updated] = await tx
    .update(tasks)
    .set({ ...changes, version: sql`${tasks.version} + 1`, updatedAt: new Date() })
    .where(eq(tasks.id, task.id))
    .returning();
  return updated!;
}

/** Pending dependencies that still block `taskId` (target not done, not resolved by hand). */
async function blockingDependencies(tx: Tx, project: ProjectRow, id: string) {
  return tx
    .select({ dependencyId: dependencies.id, targetId: dependencies.targetId, title: tasks.title, status: tasks.status })
    .from(dependencies)
    .innerJoin(tasks, eq(tasks.id, dependencies.targetId))
    .where(
      and(
        eq(dependencies.projectId, project.id),
        eq(dependencies.sourceType, "task"),
        eq(dependencies.sourceId, id),
        eq(dependencies.status, "pending"),
        ne(tasks.status, "done"),
      ),
    );
}

async function releaseRunClaims(tx: Tx, run: RunRow): Promise<string[]> {
  const released = await tx
    .update(claims)
    .set({ status: "released", updatedAt: new Date() })
    .where(and(eq(claims.runId, run.id), eq(claims.status, "active")))
    .returning({ id: claims.id, key: claims.resourceKey });
  return released.map((c) => c.key);
}

/** The most recent handoff left on a task by an earlier run, if any. */
async function latestHandoff(tx: Tx, id: string) {
  const [prev] = await tx
    .select({ run: agentRuns, agentName: agents.name })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(and(eq(agentRuns.taskId, id), inArray(agentRuns.status, ["handed_off", "abandoned", "failed", "cancelled"])))
    .orderBy(desc(agentRuns.startedAt))
    .limit(1);
  if (!prev) return null;
  return {
    from_run_id: prev.run.id,
    from_agent: { agent_id: prev.run.agentId, name: prev.agentName },
    status: prev.run.status,
    note: prev.run.handoffNote ?? prev.run.summary ?? prev.run.failureMessage ?? null,
    ended_at: prev.run.endedAt?.toISOString() ?? null,
  };
}

/**
 * Ends `run` without completing its task: the task returns to the ready queue, unassigned,
 * claims are released and a `task.handoff` event tells every device it is up for grabs.
 */
export async function handOff(
  tx: Tx,
  project: ProjectRow,
  run: RunRow,
  agent: AgentRow,
  status: "failed" | "cancelled" | "handed_off" | "abandoned",
  details: { note?: string | undefined; failure?: string | undefined; correlationId?: string | undefined },
): Promise<void> {
  const now = new Date();
  const handoffNote =
    details.note ??
    run.handoffNote ??
    (status === "abandoned" ? `${agent.name} went offline before finishing this task.` : null);
  await tx
    .update(agentRuns)
    .set({ status, endedAt: now, handoffNote, failureMessage: details.failure ?? run.failureMessage })
    .where(eq(agentRuns.id, run.id));
  const releasedFiles = await releaseRunClaims(tx, run);

  const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).for("update").limit(1);
  let updated = task ?? null;
  if (task && task.assignedActorType === "agent" && task.assignedActorId === agent.id && task.status !== "done" && task.status !== "cancelled") {
    const changes: Partial<TaskRow> = { assignedActorType: null, assignedActorId: null, ownerUserId: null };
    if (canTransition(task.status, "ready")) changes.status = "ready";
    if (task.status === "blocked") changes.blockedReason = null;
    updated = await updateTask(tx, task, changes);
  }
  await tx
    .update(agents)
    .set({
      status: status === "abandoned" ? "offline" : "idle",
      currentRunId: null,
      currentTaskId: null,
      waitingTaskId: null,
      updatedAt: now,
      version: sql`${agents.version} + 1`,
    })
    .where(eq(agents.id, agent.id));

  const verb = status === "abandoned" ? "went offline on" : status === "failed" ? "could not finish" : status === "cancelled" ? "stopped" : "handed off";
  await queueEvent(tx, {
    organizationId: project.organizationId,
    projectId: project.id,
    type: "task.handoff",
    actor: agentActor(agent),
    correlationId: details.correlationId,
    payload: {
      task_id: run.taskId,
      run_id: run.id,
      agent_id: agent.id,
      run_status: status,
      handoff_note: handoffNote,
      released_files: releasedFiles,
      ...(updated ? { version: updated.version, task: taskDto(updated) } : {}),
    },
    activity: { resourceType: "task", resourceId: run.taskId, taskId: run.taskId, summary: `${agent.name} ${verb} “${task?.title ?? run.taskId}”` },
  });
}

/**
 * Turns runs whose agent stopped heart-beating into handoffs. Runs when an agent asks for work
 * (next-task) and from the background stale-run sweeper (maintenance/staleRunSweeper.ts),
 * always inside the project's tenant transaction.
 */
export async function reapStaleRuns(tx: Tx, project: ProjectRow, correlationId?: string): Promise<number> {
  const cutoff = new Date(Date.now() - AGENT_STALE_MS);
  const stale = await tx
    .select({ run: agentRuns, agent: agents })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(and(eq(agentRuns.projectId, project.id), eq(agentRuns.status, "running"), lt(agents.lastHeartbeatAt, cutoff)))
    .for("update", { of: agentRuns, skipLocked: true });
  for (const { run, agent } of stale) {
    await handOff(tx, project, run, agent, "abandoned", { correlationId });
  }
  return stale.length;
}

/** Starts `agent` on `task` (locked). Shared by explicit starts and next-task pickup. */
async function startRunOnTask(tx: Tx, project: ProjectRow, agent: AgentRow, task: TaskRow, correlationId: string) {
  if (task.status === "done" || task.status === "cancelled") throw new ApiError("CONFLICT", `The task is already ${task.status}.`);
  const mine = task.assignedActorType === "agent" && task.assignedActorId === agent.id;
  // Slice 8: an agent cannot take work that needs capabilities it does not have (a retried
  // start of a run it already has on the task is still answered below).
  const missing = missingCapabilities(task.requiredCapabilities, agent.capabilities);
  const retried =
    missing.length > 0 &&
    (
      await tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(and(eq(agentRuns.agentId, agent.id), eq(agentRuns.taskId, task.id), eq(agentRuns.status, "running")))
        .limit(1)
    ).length > 0;
  if (missing.length > 0 && !retried) {
    throw new ApiError("CONFLICT", `${agent.name} cannot do this task: it needs ${missing.join(", ")}.`, {
      reason: "capability_mismatch",
      missing_capabilities: missing,
      required_capabilities: task.requiredCapabilities,
    });
  }

  // Someone else holds the task: refuse while they are live; take over once they are offline.
  const [otherRun] = await tx
    .select({ run: agentRuns, agent: agents })
    .from(agentRuns)
    .innerJoin(agents, eq(agents.id, agentRuns.agentId))
    .where(and(eq(agentRuns.taskId, task.id), eq(agentRuns.status, "running"), ne(agentRuns.agentId, agent.id)))
    .limit(1);
  if (otherRun) {
    if (isAgentLive(otherRun.agent)) {
      throw new ApiError("CONFLICT", `${otherRun.agent.name} is already working on this task.`, {
        reason: "task_taken",
        holder: { agent_id: otherRun.agent.id, name: otherRun.agent.name, owner_user_id: otherRun.agent.ownerUserId },
      });
    }
    await handOff(tx, project, otherRun.run, otherRun.agent, "abandoned", { correlationId });
    task = await lockTask(tx, project, task.id);
  } else if (task.assignedActorType === "human" && task.status === "in_progress") {
    throw new ApiError("CONFLICT", "A person is working on this task.", {
      reason: "task_taken",
      holder: { user_id: task.assignedActorId },
    });
  }

  // Idempotent: a retried start returns the run that is already going.
  const [existing] = await tx
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.agentId, agent.id), eq(agentRuns.status, "running")))
    .limit(1);
  if (existing && existing.taskId === task.id) {
    return {
      run: existing,
      task,
      handoff: await latestHandoff(tx, task.id),
      blockedBy: await blockingDependencies(tx, project, task.id),
      work: await workContext(tx, project.id, task),
    };
  }
  if (existing) throw new ApiError("CONFLICT", "This agent is already running another task.", { reason: "agent_busy", run_id: existing.id });

  const handoff = await latestHandoff(tx, task.id);
  const changes: Partial<TaskRow> = { assignedActorType: "agent", assignedActorId: agent.id, ownerUserId: null };
  if (task.status !== "in_progress") {
    if (!canTransition(task.status, "in_progress")) throw new ApiError("CONFLICT", `A task cannot move from ${task.status} to in_progress.`);
    changes.status = "in_progress";
    if (task.status === "blocked") changes.blockedReason = null;
  }
  const updated = mine && task.status === "in_progress" ? task : await updateTask(tx, task, changes);

  const now = new Date();
  const [run] = await tx
    .insert(agentRuns)
    .values({
      id: newId("run"),
      organizationId: project.organizationId,
      projectId: project.id,
      agentId: agent.id,
      taskId: task.id,
      status: "running",
      continuesRunId: handoff?.from_run_id ?? null,
      startedAt: now,
    })
    .returning();
  await tx
    .update(agents)
    .set({ status: "working", currentRunId: run!.id, currentTaskId: task.id, waitingTaskId: null, lastHeartbeatAt: now, updatedAt: now, version: sql`${agents.version} + 1` })
    .where(eq(agents.id, agent.id));

  await queueEvent(tx, {
    organizationId: project.organizationId,
    projectId: project.id,
    type: "agent.started",
    actor: agentActor(agent),
    correlationId,
    payload: {
      agent_id: agent.id,
      run_id: run!.id,
      task_id: task.id,
      continues_run_id: run!.continuesRunId,
      version: updated.version,
      // Carried under `task.*` too, so every device's board updates from one event.
      task: taskDto(updated),
    },
    activity: {
      resourceType: "agent",
      resourceId: agent.id,
      taskId: task.id,
      summary: handoff ? `${agent.name} picked up “${task.title}” from ${handoff.from_agent.name}` : `${agent.name} started “${task.title}”`,
    },
  });
  // Mirror as a task event: desktops project `task.*` events onto their task boards.
  await queueEvent(tx, {
    organizationId: project.organizationId,
    projectId: project.id,
    type: "task.claimed",
    actor: agentActor(agent),
    correlationId,
    payload: { task_id: task.id, version: updated.version, assignee: { type: "agent", id: agent.id }, status: "in_progress", task: taskDto(updated) },
    activity: { resourceType: "task", resourceId: task.id, taskId: task.id, summary: `Assigned to ${agent.name}` },
  });
  return { run: run!, task: updated, handoff, blockedBy: await blockingDependencies(tx, project, task.id), work: await workContext(tx, project.id, updated) };
}

function startResponse(result: Awaited<ReturnType<typeof startRunOnTask>>) {
  return {
    run: runDto(result.run),
    task: taskDto(result.task),
    handoff: result.handoff,
    blocked_by: result.blockedBy.map((b) => ({ dependency_id: b.dependencyId, task_id: b.targetId, title: b.title, status: b.status })),
    // Slice 6: the shared work around this task (work item, other subtasks, finished upstream
    // tasks with their summaries and files). Teammate data.
    work: result.work,
  };
}

// ---------------------------------------------------------------- routes

export function agentRoutes(deps: { db: Database }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const guard = { preHandler: [api.authenticate, api.resolveTenant] };
    const { db } = deps;

    // ------------------------------------------------------------ agents

    r.get("/projects/:projectId/agents", { ...guard, schema: { params: projectParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.read");
        return listAgentDtos(tx, project.id);
      });
      return ok(request, reply, data);
    });

    // Register (idempotent per member + device + local agent id).
    r.post("/projects/:projectId/agents", { ...guard, schema: { params: projectParams, body: registerBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
        const now = new Date();
        const [existing] = await tx
          .select()
          .from(agents)
          .where(
            and(
              eq(agents.projectId, project.id),
              eq(agents.ownerUserId, tenant.userId),
              eq(agents.deviceId, body.device_id),
              eq(agents.clientAgentId, body.client_agent_id),
            ),
          )
          .for("update")
          .limit(1);
        if (existing) {
          const [updated] = await tx
            .update(agents)
            .set({
              name: body.name,
              role: body.role,
              ...(body.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
              lastHeartbeatAt: now,
              status: existing.currentRunId ? existing.status : "idle",
              ...(existing.currentRunId ? {} : { waitingTaskId: null }),
              updatedAt: now,
            })
            .where(eq(agents.id, existing.id))
            .returning();
          return { status: 200, agent: updated! };
        }
        const [agent] = await tx
          .insert(agents)
          .values({
            id: newId("agent"),
            organizationId: project.organizationId,
            projectId: project.id,
            ownerUserId: tenant.userId,
            deviceId: body.device_id,
            clientAgentId: body.client_agent_id,
            name: body.name,
            role: body.role,
            capabilities: body.capabilities ?? null,
            status: "idle",
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        await queueEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "agent.created",
          actor: humanActor(tenant),
          correlationId: request.id,
          payload: { agent_id: agent!.id, name: agent!.name, role: agent!.role, capabilities: agent!.capabilities, owner_user_id: tenant.userId },
          activity: { resourceType: "agent", resourceId: agent!.id, summary: `Added agent ${agent!.name}` },
        });
        return { status: 201, agent: agent! };
      });
      const [owner] = await withTenant(db, tenant, (tx) => tx.select({ name: users.displayName }).from(users).where(eq(users.id, tenant.userId)).limit(1));
      return ok(request, reply, agentDto(result.agent, owner?.name ?? null), { status: result.status });
    });

    // Liveness + latest progress. Extends the agent's claims; no event (ephemeral).
    r.post("/projects/:projectId/agents/:agentId/heartbeat", { ...guard, schema: { params: agentParams, body: heartbeatBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const body = request.body;
      const agent = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        const agent = await loadOwnAgent(tx, tenant, project, request.params.agentId);
        const now = new Date();
        const [updated] = await tx
          .update(agents)
          .set({
            lastHeartbeatAt: now,
            ...(body.status && agent.currentRunId ? { status: body.status } : {}),
            ...(agent.status === "offline" ? { status: agent.currentRunId ? "working" : "idle", waitingTaskId: null } : {}),
          })
          .where(eq(agents.id, agent.id))
          .returning();
        if (agent.currentRunId) {
          if (body.progress_note !== undefined) {
            await tx.update(agentRuns).set({ handoffNote: body.progress_note || null }).where(and(eq(agentRuns.id, agent.currentRunId), eq(agentRuns.status, "running")));
          }
          await tx
            .update(claims)
            .set({ expiresAt: new Date(now.getTime() + CLAIM_TTL_MS), updatedAt: now })
            .where(and(eq(claims.runId, agent.currentRunId), eq(claims.status, "active")));
        }
        return updated!;
      });
      return ok(request, reply, agentDto(agent, null));
    });

    // Pick the next ready task this agent may take and start it, atomically.
    r.post("/projects/:projectId/agents/:agentId/next-task", { ...guard, schema: { params: agentParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
        await reapStaleRuns(tx, project, request.id);
        const agent = await loadOwnAgent(tx, tenant, project, request.params.agentId);
        const [candidate] = await tx
          .select()
          .from(tasks)
          .where(
            and(
              eq(tasks.projectId, project.id),
              eq(tasks.status, "ready"),
              or(sql`${tasks.assignedActorId} IS NULL`, and(eq(tasks.assignedActorType, "agent"), eq(tasks.assignedActorId, agent.id))),
              // Slice 8: only work this agent can do, and not work it just failed (others first).
              agentCanDo(agent.id),
              notFailedRecentlyBy(agent.id),
              sql`NOT EXISTS (
                SELECT 1 FROM dependencies d JOIN tasks t ON t.id = d.target_id
                WHERE d.project_id = ${project.id} AND d.source_type = 'task' AND d.source_id = ${tasks.id}
                  AND d.status = 'pending' AND t.status <> 'done')`,
              // A work item with open subtasks is not itself work to take: its subtasks are.
              sql`NOT EXISTS (
                SELECT 1 FROM tasks c
                WHERE c.parent_task_id = ${tasks.id} AND c.project_id = ${project.id} AND c.status NOT IN ('done', 'cancelled'))`,
            ),
          )
          .orderBy(
            sql`CASE ${tasks.priority} WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC`,
            // Handed-back work first: someone already started it.
            sql`(SELECT count(*) FROM agent_runs ar WHERE ar.task_id = ${tasks.id}) DESC`,
            asc(tasks.createdAt),
          )
          .for("update", { skipLocked: true })
          .limit(1);
        if (!candidate) {
          // Nothing ready. Say what this agent could take once its dependencies finish, so it
          // can wait for that instead of spinning. Asking for work counts as a sign of life.
          const waiting = agent.currentRunId ? [] : await waitingOn(tx, project.id, agent.id);
          const now = new Date();
          await tx
            .update(agents)
            .set({
              lastHeartbeatAt: now,
              // G6: the task it waits to take (the first one it would get), or none when idle.
              ...(agent.currentRunId ? {} : { status: waiting.length > 0 ? "waiting" : "idle", waitingTaskId: waiting[0]?.task_id ?? null }),
              updatedAt: now,
            })
            .where(eq(agents.id, agent.id));
          return { waiting };
        }
        return { started: await startRunOnTask(tx, project, agent, candidate, request.id) };
      });
      return ok(
        request,
        reply,
        "started" in result && result.started
          ? startResponse(result.started)
          : { run: null, task: null, handoff: null, blocked_by: [], work: null, waiting_on: "waiting" in result ? result.waiting : [] },
      );
    });

    // ------------------------------------------------------------ runs

    r.post("/projects/:projectId/agent-runs", { ...guard, schema: { params: projectParams, body: startRunBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const body = request.body;
      // Optional: a device retrying a start whose answer it lost gets the same run back
      // (no second task for a new title).
      const key = readIdempotencyKey(request, false);
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
        return withIdempotency(
          tx,
          { actorId: tenant.userId, key, organizationId: project.organizationId, hash: requestHash("POST", request.url, body) },
          async () => {
            const agent = await loadOwnAgent(tx, tenant, project, body.agent_id);
            let task: TaskRow;
            if (body.task_id) {
              task = await lockTask(tx, project, body.task_id);
            } else {
              const now = new Date();
              const [created] = await tx
                .insert(tasks)
                .values({
                  id: newId("task"),
                  organizationId: project.organizationId,
                  projectId: project.id,
                  title: body.title!,
                  description: body.description ?? null,
                  status: "ready",
                  priority: "medium",
                  createdByType: "human",
                  createdById: tenant.userId,
                  createdAt: now,
                  updatedAt: now,
                })
                .returning();
              task = created!;
              await queueEvent(tx, {
                organizationId: project.organizationId,
                projectId: project.id,
                type: "task.created",
                actor: humanActor(tenant),
                correlationId: request.id,
                payload: { task_id: task.id, version: 1, task: taskDto(task) },
                activity: { resourceType: "task", resourceId: task.id, taskId: task.id, summary: `Created task “${task.title}” for ${agent.name}` },
              });
            }
            return { status: 201, body: startResponse(await startRunOnTask(tx, project, agent, task, request.id)) };
          },
        );
      });
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return ok(request, reply, result.body, { status: result.status });
    });

    r.get("/projects/:projectId/agent-runs", { ...guard, schema: { params: projectParams, querystring: listRunsQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const q = request.query;
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.read");
        return listRunDtos(tx, project.id, q);
      });
      return ok(request, reply, data);
    });

    r.post("/projects/:projectId/agent-runs/:runId/finish", { ...guard, schema: { params: runParams, body: finishBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const body = request.body;
      const run = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        const [run] = await tx
          .select()
          .from(agentRuns)
          .where(and(eq(agentRuns.id, request.params.runId), eq(agentRuns.projectId, project.id)))
          .for("update")
          .limit(1);
        if (!run) throw new ApiError("NOT_FOUND");
        const agent = await loadOwnAgent(tx, tenant, project, run.agentId);
        // Finishing twice is a no-op (retries after a dropped connection).
        if (run.status !== "running") return run;

        if (body.outcome !== "completed") {
          const status = body.outcome === "handoff" ? "handed_off" : body.outcome;
          await handOff(tx, project, run, agent, status, {
            note: body.handoff_note ?? body.summary,
            failure: body.outcome === "failed" ? body.summary : undefined,
            correlationId: request.id,
          });
        } else {
          const now = new Date();
          await tx.update(agentRuns).set({ status: "completed", endedAt: now, summary: body.summary ?? null }).where(eq(agentRuns.id, run.id));
          await releaseRunClaims(tx, run);
          const task = await lockTask(tx, project, run.taskId);
          let updated = task;
          if (task.status !== "done") {
            if (!canTransition(task.status, "done")) throw new ApiError("CONFLICT", `A task cannot move from ${task.status} to done.`);
            updated = await updateTask(tx, task, { status: "done", completedAt: now, blockedReason: null });
          }
          await tx
            .update(agents)
            .set({ status: "idle", currentRunId: null, currentTaskId: null, waitingTaskId: null, lastHeartbeatAt: now, updatedAt: now, version: sql`${agents.version} + 1` })
            .where(eq(agents.id, agent.id));
          // Tasks waiting on this one are now unblocked.
          const unblocked = await tx
            .update(dependencies)
            .set({ status: "satisfied", resolvedAt: now })
            .where(and(eq(dependencies.projectId, project.id), eq(dependencies.targetType, "task"), eq(dependencies.targetId, task.id), eq(dependencies.status, "pending")))
            .returning({ id: dependencies.id, sourceId: dependencies.sourceId });
          await queueEvent(tx, {
            organizationId: project.organizationId,
            projectId: project.id,
            type: "task.completed",
            actor: agentActor(agent),
            correlationId: request.id,
            payload: {
              task_id: task.id,
              version: updated.version,
              run_id: run.id,
              agent_id: agent.id,
              summary: body.summary ?? null,
              // The checks that ran before it finished (none reported: null, nothing claimed).
              checks: body.checks ?? null,
              unblocked_task_ids: unblocked.map((u) => u.sourceId),
              task: taskDto(updated),
            },
            activity: { resourceType: "task", resourceId: task.id, taskId: task.id, summary: `${agent.name} completed “${task.title}”` },
          });
          for (const dep of unblocked) {
            await queueEvent(tx, {
              organizationId: project.organizationId,
              projectId: project.id,
              type: "dependency.resolved",
              actor: agentActor(agent),
              correlationId: request.id,
              payload: { dependency_id: dep.id, source_task_id: dep.sourceId, target_task_id: task.id },
              activity: { resourceType: "dependency", resourceId: dep.id, taskId: dep.sourceId, summary: `Unblocked by “${task.title}”` },
            });
          }
        }
        const [after] = await tx.select().from(agentRuns).where(eq(agentRuns.id, run.id)).limit(1);
        return after!;
      });
      return ok(request, reply, runDto(run));
    });

    // ------------------------------------------------------------ claims

    r.get("/projects/:projectId/claims", { ...guard, schema: { params: projectParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.read");
        return listClaimDtos(tx, project.id);
      });
      return ok(request, reply, data);
    });

    r.post("/projects/:projectId/claims", { ...guard, schema: { params: projectParams, body: claimBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        const agent = await loadOwnAgent(tx, tenant, project, body.agent_id);
        const [run] = await tx.select().from(agentRuns).where(and(eq(agentRuns.id, body.run_id), eq(agentRuns.agentId, agent.id))).limit(1);
        if (!run || run.status !== "running") throw new ApiError("CONFLICT", "The run is not active.", { reason: "run_not_active" });

        const now = new Date();
        const expiresAt = new Date(now.getTime() + CLAIM_TTL_MS);
        // Keys compare case-insensitively (src/A.ts and src/a.ts are one file on Windows and
        // macOS); the key is stored as given. The transaction lock serialises claims of the
        // same file, so two agents cannot both insert a claim when none exists yet.
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${project.id}::text || ':' || lower(${body.resource_key}::text), 0))`);
        const holders = await tx
          .select({ claim: claims, agent: agents, ownerName: users.displayName, taskTitle: tasks.title })
          .from(claims)
          .innerJoin(agents, eq(agents.id, claims.actorId))
          .leftJoin(users, eq(users.id, agents.ownerUserId))
          .leftJoin(tasks, eq(tasks.id, claims.taskId))
          .where(
            and(
              eq(claims.projectId, project.id),
              eq(claims.resourceType, body.resource_type),
              sql`lower(${claims.resourceKey}) = lower(${body.resource_key}::text)`,
              eq(claims.status, "active"),
            ),
          )
          .for("update", { of: claims });
        let own: (typeof holders)[number]["claim"] | null = null;
        for (const holder of holders) {
          if (holder.claim.runId === run.id) {
            own = holder.claim;
            continue;
          }
          const live = holder.claim.expiresAt.getTime() > now.getTime() && isAgentLive(holder.agent, now.getTime());
          if (!live) {
            await tx.update(claims).set({ status: "expired", updatedAt: now }).where(eq(claims.id, holder.claim.id));
            continue;
          }
          // A live claim by another agent: the caller must coordinate, not overwrite.
          throw new ApiError("CONFLICT", `${holder.agent.name} is editing ${body.resource_key}.`, {
            reason: "claimed",
            holder: {
              claim_id: holder.claim.id,
              agent_id: holder.agent.id,
              agent_name: holder.agent.name,
              owner_user_id: holder.agent.ownerUserId,
              owner_name: holder.ownerName,
              task_id: holder.claim.taskId,
              task_title: holder.taskTitle,
              expires_at: holder.claim.expiresAt.toISOString(),
            },
          });
        }
        if (own) {
          const [refreshed] = await tx.update(claims).set({ expiresAt, updatedAt: now }).where(eq(claims.id, own.id)).returning();
          return { status: 200, claim: refreshed! };
        }
        const [claim] = await tx
          .insert(claims)
          .values({
            id: newId("claim"),
            organizationId: project.organizationId,
            projectId: project.id,
            actorType: "agent",
            actorId: agent.id,
            ownerUserId: tenant.userId,
            runId: run.id,
            taskId: run.taskId,
            resourceType: body.resource_type,
            resourceKey: body.resource_key,
            status: "active",
            expiresAt,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        await queueEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "claim.created",
          actor: agentActor(agent),
          correlationId: request.id,
          payload: { claim_id: claim!.id, agent_id: agent.id, run_id: run.id, task_id: run.taskId, resource_type: body.resource_type, resource_key: body.resource_key },
          activity: { resourceType: "claim", resourceId: claim!.id, taskId: run.taskId, summary: `${agent.name} is editing ${body.resource_key}` },
        });
        return { status: 201, claim: claim! };
      });
      return ok(
        request,
        reply,
        {
          claim_id: result.claim.id,
          resource_type: result.claim.resourceType,
          resource_key: result.claim.resourceKey,
          run_id: result.claim.runId,
          expires_at: result.claim.expiresAt.toISOString(),
        },
        { status: result.status },
      );
    });

    r.post("/projects/:projectId/claims/:claimId/release", { ...guard, schema: { params: claimParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        const [claim] = await tx
          .select()
          .from(claims)
          .where(and(eq(claims.id, request.params.claimId), eq(claims.projectId, project.id)))
          .for("update")
          .limit(1);
        if (!claim) throw new ApiError("NOT_FOUND");
        if (claim.ownerUserId !== tenant.userId) throw new ApiError("FORBIDDEN", "This claim belongs to another member's agent.");
        if (claim.status !== "active") return;
        await tx.update(claims).set({ status: "released", updatedAt: new Date() }).where(eq(claims.id, claim.id));
        await queueEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "claim.released",
          actor: { type: claim.actorType, id: claim.actorId },
          correlationId: request.id,
          payload: { claim_id: claim.id, resource_type: claim.resourceType, resource_key: claim.resourceKey },
          activity: { resourceType: "claim", resourceId: claim.id, taskId: claim.taskId, summary: `Released ${claim.resourceKey}` },
        });
      });
      return ok(request, reply, { released: true });
    });

    // ------------------------------------------------------------ dependencies

    r.get("/projects/:projectId/dependencies", { ...guard, schema: { params: projectParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.read");
        return listDependencyDtos(tx, project.id);
      });
      return ok(request, reply, data);
    });

    r.post("/projects/:projectId/dependencies", { ...guard, schema: { params: projectParams, body: dependencyBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        if (body.source_task_id === body.target_task_id) throw new ApiError("VALIDATION_ERROR", "A task cannot depend on itself.", { field: "target_task_id" });
        const agent = body.agent_id ? await loadOwnAgent(tx, tenant, project, body.agent_id, false) : null;
        const found = await tx
          .select({ id: tasks.id, title: tasks.title, status: tasks.status })
          .from(tasks)
          .where(and(eq(tasks.projectId, project.id), inArray(tasks.id, [body.source_task_id, body.target_task_id])));
        const source = found.find((t) => t.id === body.source_task_id);
        const target = found.find((t) => t.id === body.target_task_id);
        if (!source || !target) throw new ApiError("VALIDATION_ERROR", "Both tasks must be in this project.");

        const [existing] = await tx
          .select()
          .from(dependencies)
          .where(
            and(
              eq(dependencies.projectId, project.id),
              eq(dependencies.sourceType, "task"),
              eq(dependencies.sourceId, source.id),
              eq(dependencies.targetType, "task"),
              eq(dependencies.targetId, target.id),
            ),
          )
          .limit(1);
        if (existing) return { status: 200, dep: existing, targetStatus: target.status };

        // Refuse cycles: walk from the target along "waits on" edges looking for the source.
        const edges = await tx
          .select({ from: dependencies.sourceId, to: dependencies.targetId })
          .from(dependencies)
          .where(and(eq(dependencies.projectId, project.id), eq(dependencies.sourceType, "task"), eq(dependencies.targetType, "task")));
        const next = new Map<string, string[]>();
        for (const e of edges) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
        const seen = new Set<string>();
        const queue = [target.id];
        while (queue.length > 0) {
          const id = queue.shift()!;
          if (id === source.id) throw new ApiError("CONFLICT", "That would make the tasks wait on each other.", { reason: "cycle" });
          if (seen.has(id)) continue;
          seen.add(id);
          queue.push(...(next.get(id) ?? []));
        }

        const now = new Date();
        const [dep] = await tx
          .insert(dependencies)
          .values({
            id: newId("dependency"),
            organizationId: project.organizationId,
            projectId: project.id,
            sourceType: "task",
            sourceId: source.id,
            targetType: "task",
            targetId: target.id,
            dependencyType: body.dependency_type,
            status: target.status === "done" ? "satisfied" : "pending",
            createdByType: agent ? "agent" : "human",
            createdById: agent ? agent.id : tenant.userId,
            detectedAt: now,
            resolvedAt: target.status === "done" ? now : null,
          })
          .returning();
        await queueEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "dependency.created",
          actor: agent ? agentActor(agent) : humanActor(tenant),
          correlationId: request.id,
          payload: { dependency_id: dep!.id, source_task_id: source.id, target_task_id: target.id, dependency_type: body.dependency_type },
          activity: { resourceType: "dependency", resourceId: dep!.id, taskId: source.id, summary: `“${source.title}” waits on “${target.title}”` },
        });
        return { status: 201, dep: dep!, targetStatus: target.status };
      });
      return ok(request, reply, dependencyDto(result.dep, result.targetStatus), { status: result.status });
    });

    r.post("/projects/:projectId/dependencies/:dependencyId/resolve", { ...guard, schema: { params: dependencyParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        const [dep] = await tx
          .select()
          .from(dependencies)
          .where(and(eq(dependencies.id, request.params.dependencyId), eq(dependencies.projectId, project.id)))
          .for("update")
          .limit(1);
        if (!dep) throw new ApiError("NOT_FOUND");
        const [target] = await tx.select({ status: tasks.status }).from(tasks).where(eq(tasks.id, dep.targetId)).limit(1);
        if (dep.status === "satisfied") return { dep, targetStatus: target?.status ?? null };
        const [updated] = await tx
          .update(dependencies)
          .set({ status: "satisfied", resolvedAt: new Date() })
          .where(eq(dependencies.id, dep.id))
          .returning();
        await queueEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "dependency.resolved",
          actor: humanActor(tenant),
          correlationId: request.id,
          payload: { dependency_id: dep.id, source_task_id: dep.sourceId, target_task_id: dep.targetId, manual: true },
          activity: { resourceType: "dependency", resourceId: dep.id, taskId: dep.sourceId, summary: "Marked a dependency as resolved" },
        });
        return { dep: updated!, targetStatus: target?.status ?? null };
      });
      return ok(request, reply, dependencyDto(result.dep, result.targetStatus));
    });
  };
}

