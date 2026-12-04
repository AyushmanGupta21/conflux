import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, desc, eq, gte, lt, lte, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { activityItems, isId, newId, projectMembers, tasks, type Database, type TaskStatus, type Tx } from "@conflux/db";
import { requireProjectAccess, requireTenant, withTenant, type Tenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { appendEvent, queueEvent } from "../events/eventStore";
import { readIdempotencyKey, requestHash, withIdempotency } from "../idempotency";
import { decodeCursor, pageQuerySchema, toPage } from "../pagination";
import { requiredCapabilitiesSchema } from "../agents/capabilities";

/**
 * Task API (TASK-API-TASK-001..005, api.md #15-#16, #26). Tasks are shared project
 * state: every change is a durable event, assignment and status follow explicit rules.
 */
export const TASK_STATUSES = ["backlog", "ready", "in_progress", "blocked", "in_review", "verifying", "done", "cancelled"] as const;

/** Allowed status transitions (TASK-API-TASK-004). */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = {
  backlog: ["ready", "in_progress", "blocked", "cancelled"],
  ready: ["backlog", "in_progress", "blocked", "cancelled"],
  in_progress: ["ready", "blocked", "in_review", "verifying", "done", "cancelled"],
  blocked: ["backlog", "ready", "in_progress", "cancelled"],
  in_review: ["in_progress", "verifying", "done", "blocked", "cancelled"],
  verifying: ["in_progress", "in_review", "done", "blocked"],
  done: ["in_progress"],
  cancelled: ["backlog"],
};

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return from === to || TASK_TRANSITIONS[from].includes(to);
}

const statusSchema = z.enum(TASK_STATUSES);
const prioritySchema = z.enum(["low", "medium", "high", "urgent"]);
const projectParams = z.object({ projectId: z.string().regex(/^proj_[0-9A-Z]{26}$/) });
const taskParams = projectParams.extend({ taskId: z.string().regex(/^task_[0-9A-Z]{26}$/) });
const assigneeSchema = z
  .object({ type: z.enum(["human", "agent"]), id: z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/) })
  .nullable();

const createBody = z.object({
  /** Client-generated id (offline creation, database.md #136). */
  task_id: z.string().regex(/^task_[0-9A-Z]{26}$/).optional(),
  title: z.string().trim().min(1).max(300),
  description: z.string().max(20_000).optional(),
  priority: prioritySchema.default("medium"),
  status: z.enum(["backlog", "ready"]).default("backlog"),
  parent_task_id: z.string().regex(/^task_[0-9A-Z]{26}$/).optional(),
  assignee: assigneeSchema.optional(),
  /** Agent capabilities doing it takes (slice 8); `next-task` offers it only to agents that have them. */
  required_capabilities: requiredCapabilitiesSchema.optional(),
});

const updateBody = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().max(20_000).nullable().optional(),
    priority: prioritySchema.optional(),
    status: statusSchema.optional(),
    blocked_reason: z.string().trim().min(1).max(1000).optional(),
    assignee: assigneeSchema.optional(),
    required_capabilities: requiredCapabilitiesSchema.optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: "nothing to update" });

const listQuery = pageQuerySchema.extend({
  status: statusSchema.optional(),
  assignee_id: z.string().max(128).optional(),
});
const blockBody = z.object({ reason: z.string().trim().min(1).max(1000) });
const activityQuery = pageQuerySchema.extend({
  actor_id: z.string().max(128).optional(),
  type: z.string().max(80).regex(/^[a-z_.]+$/).optional(),
  resource_type: z.string().max(40).optional(),
  resource_id: z.string().max(128).optional(),
  task_id: z.string().regex(/^task_[0-9A-Z]{26}$/).optional(),
  created_after: z.string().datetime({ offset: true }).optional(),
  created_before: z.string().datetime({ offset: true }).optional(),
});

type TaskRow = typeof tasks.$inferSelect;

export function taskDto(t: TaskRow) {
  return {
    task_id: t.id,
    project_id: t.projectId,
    parent_task_id: t.parentTaskId,
    title: t.title,
    description: t.description,
    status: t.status,
    priority: t.priority,
    assignee: t.assignedActorType && t.assignedActorId ? { type: t.assignedActorType, id: t.assignedActorId } : null,
    owner_user_id: t.ownerUserId,
    blocked_reason: t.blockedReason,
    // Slice 8: agent capabilities doing it takes; empty = any agent.
    required_capabilities: t.requiredCapabilities,
    created_by: { type: t.createdByType, id: t.createdById },
    version: t.version,
    created_at: t.createdAt.toISOString(),
    updated_at: t.updatedAt.toISOString(),
    completed_at: t.completedAt?.toISOString() ?? null,
  };
}

function readIfMatch(request: FastifyRequest): number | null {
  const header = request.headers["if-match"];
  if (!header) return null;
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(String(header).trim());
  if (!match?.[1]) throw new ApiError("VALIDATION_ERROR", "The If-Match header is invalid.", { header: "If-Match" });
  return Number(match[1]);
}

async function assertAssignable(tx: Tx, projectId: string, assignee: { type: "human" | "agent"; id: string } | null): Promise<void> {
  if (!assignee || assignee.type === "agent") return;
  if (!isId("user", assignee.id)) throw new ApiError("VALIDATION_ERROR", "Human assignees must be CONFLUX user ids.", { field: "assignee.id" });
  const [member] = await tx
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, assignee.id), eq(projectMembers.status, "active")))
    .limit(1);
  if (!member) throw new ApiError("VALIDATION_ERROR", "The assignee is not a member of this project.", { field: "assignee.id" });
}

async function loadTask(tx: Tx, projectId: string, taskId: string): Promise<TaskRow> {
  const [task] = await tx
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)))
    .for("update")
    .limit(1);
  if (!task) throw new ApiError("NOT_FOUND");
  return task;
}

function sameAssignee(task: TaskRow, next: { type: string; id: string } | null): boolean {
  return (task.assignedActorType ?? null) === (next?.type ?? null) && (task.assignedActorId ?? null) === (next?.id ?? null);
}

export type ListTasksQuery = z.infer<typeof listQuery>;

/**
 * One page of the project's tasks, newest first (`GET /tasks`; also the combined Team view).
 * The caller has already checked project access inside the same tenant transaction.
 */
export async function listTaskPage(
  tx: Tx,
  projectId: string,
  q: { status?: ListTasksQuery["status"]; assignee_id?: string | undefined; cursor?: string | undefined; limit: number },
): Promise<{ items: ReturnType<typeof taskDto>[]; nextCursor: string | null }> {
  const filters: SQL[] = [eq(tasks.projectId, projectId)];
  if (q.status) filters.push(eq(tasks.status, q.status));
  if (q.assignee_id) filters.push(eq(tasks.assignedActorId, q.assignee_id));
  if (q.cursor) {
    const c = decodeCursor(q.cursor);
    filters.push(or(lt(tasks.createdAt, c.createdAt), and(eq(tasks.createdAt, c.createdAt), lt(tasks.id, c.id)))!);
  }
  const rows = await tx
    .select()
    .from(tasks)
    .where(and(...filters))
    .orderBy(desc(tasks.createdAt), desc(tasks.id))
    .limit(q.limit + 1);
  const page = toPage(rows, q.limit);
  return { items: page.items.map(taskDto), nextCursor: page.nextCursor };
}

export function taskRoutes(deps: { db: Database }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const guard = { preHandler: [api.authenticate, api.resolveTenant] };
    const { db } = deps;
    const actorOf = (tenant: Tenant) => ({ type: "human" as const, id: tenant.userId });

    // TASK-001 — create (idempotent; client ids allowed)
    r.post("/projects/:projectId/tasks", { ...guard, schema: { params: projectParams, body: createBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const key = readIdempotencyKey(request, true);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
        return withIdempotency(
          tx,
          { actorId: tenant.userId, key, organizationId: project.organizationId, hash: requestHash("POST", request.url, body) },
          async () => {
            const taskId = body.task_id ?? newId("task");
            const [clash] = await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).limit(1);
            if (clash) throw new ApiError("CONFLICT", "A task with this id already exists.");
            if (body.parent_task_id) {
              const [parent] = await tx
                .select({ id: tasks.id })
                .from(tasks)
                .where(and(eq(tasks.id, body.parent_task_id), eq(tasks.projectId, project.id)))
                .limit(1);
              if (!parent) throw new ApiError("VALIDATION_ERROR", "The parent task is not in this project.", { field: "parent_task_id" });
            }
            await assertAssignable(tx, project.id, body.assignee ?? null);
            const now = new Date();
            const [task] = await tx
              .insert(tasks)
              .values({
                id: taskId,
                organizationId: project.organizationId,
                projectId: project.id,
                parentTaskId: body.parent_task_id ?? null,
                title: body.title,
                description: body.description ?? null,
                status: body.status,
                priority: body.priority,
                assignedActorType: body.assignee?.type ?? null,
                assignedActorId: body.assignee?.id ?? null,
                ownerUserId: body.assignee?.type === "human" ? body.assignee.id : null,
                requiredCapabilities: body.required_capabilities ?? [],
                createdByType: "human",
                createdById: tenant.userId,
                createdAt: now,
                updatedAt: now,
              })
              .returning();
            const evt = await appendEvent(tx, {
              organizationId: project.organizationId,
              projectId: project.id,
              type: "task.created",
              actor: actorOf(tenant),
              correlationId: request.id,
              payload: { task_id: taskId, version: 1, task: taskDto(task!) },
              activity: { resourceType: "task", resourceId: taskId, taskId, summary: `Created task “${body.title}”` },
            });
            return { status: 201, body: { data: taskDto(task!), meta: { event_sequence: evt.sequence } } };
          },
        );
      });
      reply.header("etag", `"${result.body.data.version}"`);
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return ok(request, reply, result.body.data, { status: result.status, meta: result.body.meta });
    });

    // list (cursor; filters)
    r.get("/projects/:projectId/tasks", { ...guard, schema: { params: projectParams, querystring: listQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const q = request.query;
      const page = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.read");
        return listTaskPage(tx, project.id, q);
      });
      return ok(request, reply, page.items, { nextCursor: page.nextCursor });
    });

    r.get("/projects/:projectId/tasks/:taskId", { ...guard, schema: { params: taskParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const task = await withTenant(db, tenant, async (tx) => {
        await requireProjectAccess(tx, tenant, request.params.projectId, "task.read");
        const [row] = await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, request.params.taskId), eq(tasks.projectId, request.params.projectId)))
          .limit(1);
        if (!row) throw new ApiError("NOT_FOUND");
        return row;
      });
      reply.header("etag", `"${task.version}"`);
      return ok(request, reply, taskDto(task));
    });

    /** Shared mutation path: lock, version check, apply, single event per logical change. */
    async function mutate(
      request: FastifyRequest,
      tenant: Tenant,
      projectId: string,
      taskId: string,
      apply: (task: TaskRow, tx: Tx) => Promise<{ changes: Partial<TaskRow>; type: string; summary: string; payload?: Record<string, unknown> } | null>,
    ) {
      const expected = readIfMatch(request);
      return withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, projectId, "task.write");
        const task = await loadTask(tx, project.id, taskId);
        if (expected !== null && expected !== task.version) {
          throw new ApiError("RESOURCE_VERSION_CONFLICT", undefined, { expected_version: expected, current_version: task.version });
        }
        const change = await apply(task, tx);
        if (!change || Object.keys(change.changes).length === 0) return { task, sequence: project.eventSequence };
        const [updated] = await tx
          .update(tasks)
          .set({ ...change.changes, version: sql`${tasks.version} + 1`, updatedAt: new Date() })
          .where(eq(tasks.id, task.id))
          .returning();
        const evt = await appendEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: change.type,
          actor: actorOf(tenant),
          correlationId: request.id,
          // The resulting task travels with the event so clients apply it deterministically.
          payload: { task_id: task.id, version: updated!.version, ...(change.payload ?? {}), task: taskDto(updated!) },
          activity: { resourceType: "task", resourceId: task.id, taskId: task.id, summary: change.summary },
        });
        return { task: updated!, sequence: evt.sequence };
      });
    }

    function statusChanges(task: TaskRow, to: TaskStatus, reason?: string): Partial<TaskRow> {
      if (!canTransition(task.status, to)) {
        throw new ApiError("CONFLICT", `A task cannot move from ${task.status} to ${to}.`, { from: task.status, to, allowed: TASK_TRANSITIONS[task.status] });
      }
      if (to === "blocked" && !reason && !task.blockedReason) {
        throw new ApiError("VALIDATION_ERROR", "Say why the task is blocked.", { field: "blocked_reason" });
      }
      const changes: Partial<TaskRow> = { status: to };
      if (to === "blocked") changes.blockedReason = reason ?? task.blockedReason;
      else if (task.status === "blocked") changes.blockedReason = null;
      if (to === "done") changes.completedAt = new Date();
      else if (task.status === "done") changes.completedAt = null;
      return changes;
    }

    // TASK-002/003/004 — update fields, (re)assign, change status
    r.patch("/projects/:projectId/tasks/:taskId", { ...guard, schema: { params: taskParams, body: updateBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const body = request.body;
      const result = await mutate(request, tenant, request.params.projectId, request.params.taskId, async (task, tx) => {
        const changes: Partial<TaskRow> = {};
        if (body.title !== undefined && body.title !== task.title) changes.title = body.title;
        if (body.description !== undefined && body.description !== task.description) changes.description = body.description;
        if (body.priority !== undefined && body.priority !== task.priority) changes.priority = body.priority;
        if (body.required_capabilities !== undefined && body.required_capabilities.join(",") !== task.requiredCapabilities.join(",")) {
          changes.requiredCapabilities = body.required_capabilities;
        }
        let reassigned = false;
        if (body.assignee !== undefined && !sameAssignee(task, body.assignee)) {
          await assertAssignable(tx, task.projectId, body.assignee);
          changes.assignedActorType = body.assignee?.type ?? null;
          changes.assignedActorId = body.assignee?.id ?? null;
          changes.ownerUserId = body.assignee?.type === "human" ? body.assignee.id : null;
          reassigned = true;
        }
        if (body.status !== undefined && body.status !== task.status) Object.assign(changes, statusChanges(task, body.status, body.blocked_reason));
        if (Object.keys(changes).length === 0) return null;

        const statusChanged = changes.status !== undefined;
        const type = reassigned && !statusChanged && Object.keys(changes).every((k) => ["assignedActorType", "assignedActorId", "ownerUserId"].includes(k))
          ? "task.reassigned"
          : statusChanged && changes.status === "done"
            ? "task.completed"
            : statusChanged && changes.status === "blocked"
              ? "task.blocked"
              : "task.updated";
        return {
          changes,
          type,
          summary:
            type === "task.reassigned"
              ? body.assignee
                ? `Assigned to ${body.assignee.type} ${body.assignee.id}`
                : "Unassigned"
              : statusChanged
                ? `Moved from ${task.status} to ${changes.status}`
                : "Updated task details",
          payload: {
            changes: {
              ...(changes.title !== undefined ? { title: changes.title } : {}),
              ...(changes.description !== undefined ? { description: changes.description } : {}),
              ...(changes.priority !== undefined ? { priority: changes.priority } : {}),
              ...(changes.requiredCapabilities !== undefined ? { required_capabilities: changes.requiredCapabilities } : {}),
              ...(statusChanged ? { status: changes.status, previous_status: task.status } : {}),
              ...(changes.blockedReason !== undefined ? { blocked_reason: changes.blockedReason } : {}),
              ...(reassigned ? { assignee: body.assignee ?? null } : {}),
            },
          },
        };
      });
      reply.header("etag", `"${result.task.version}"`);
      return ok(request, reply, taskDto(result.task), { meta: { event_sequence: result.sequence } });
    });

    // claim: take the task yourself and start it
    r.post("/projects/:projectId/tasks/:taskId/claim", { ...guard, schema: { params: taskParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const result = await mutate(request, tenant, request.params.projectId, request.params.taskId, async (task) => {
        const mine = task.assignedActorType === "human" && task.assignedActorId === tenant.userId;
        if (task.assignedActorId && !mine && task.status === "in_progress") {
          throw new ApiError("CONFLICT", "Someone else is already working on this task.", {
            assignee: { type: task.assignedActorType, id: task.assignedActorId },
          });
        }
        const changes: Partial<TaskRow> = { assignedActorType: "human", assignedActorId: tenant.userId, ownerUserId: tenant.userId };
        if (task.status !== "in_progress") Object.assign(changes, statusChanges(task, "in_progress"));
        if (mine && task.status === "in_progress") return null;
        return { changes, type: "task.claimed", summary: "Claimed the task", payload: { assignee: { type: "human", id: tenant.userId }, status: "in_progress" } };
      });
      return ok(request, reply, taskDto(result.task), { meta: { event_sequence: result.sequence } });
    });

    r.post("/projects/:projectId/tasks/:taskId/complete", { ...guard, schema: { params: taskParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const result = await mutate(request, tenant, request.params.projectId, request.params.taskId, async (task) => {
        if (task.status === "done") return null;
        return { changes: statusChanges(task, "done"), type: "task.completed", summary: "Completed the task", payload: { previous_status: task.status } };
      });
      return ok(request, reply, taskDto(result.task), { meta: { event_sequence: result.sequence } });
    });

    r.post("/projects/:projectId/tasks/:taskId/block", { ...guard, schema: { params: taskParams, body: blockBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const reason = request.body.reason;
      const result = await mutate(request, tenant, request.params.projectId, request.params.taskId, async (task) => ({
        changes: task.status === "blocked" ? { blockedReason: reason } : statusChanges(task, "blocked", reason),
        type: "task.blocked",
        summary: `Blocked: ${reason}`,
        payload: { reason, previous_status: task.status },
      }));
      return ok(request, reply, taskDto(result.task), { meta: { event_sequence: result.sequence } });
    });

    // TASK-005 — activity (api.md #26)
    r.get("/projects/:projectId/activity", { ...guard, schema: { params: projectParams, querystring: activityQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const q = request.query;
      const rows = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "project.read");
        const filters: SQL[] = [eq(activityItems.projectId, project.id)];
        if (q.actor_id) filters.push(eq(activityItems.actorId, q.actor_id));
        if (q.type) filters.push(eq(activityItems.type, q.type));
        if (q.resource_type) filters.push(eq(activityItems.resourceType, q.resource_type));
        if (q.resource_id) filters.push(eq(activityItems.resourceId, q.resource_id));
        if (q.task_id) filters.push(eq(activityItems.taskId, q.task_id));
        if (q.created_after) filters.push(gte(activityItems.createdAt, new Date(q.created_after)));
        if (q.created_before) filters.push(lte(activityItems.createdAt, new Date(q.created_before)));
        if (q.cursor) {
          const c = decodeCursor(q.cursor);
          filters.push(or(lt(activityItems.createdAt, c.createdAt), and(eq(activityItems.createdAt, c.createdAt), lt(activityItems.id, c.id)))!);
        }
        return tx
          .select()
          .from(activityItems)
          .where(and(...filters))
          .orderBy(desc(activityItems.createdAt), desc(activityItems.id))
          .limit(q.limit + 1);
      });
      const page = toPage(rows, q.limit);
      return ok(
        request,
        reply,
        page.items.map((a) => ({
          activity_id: a.id,
          event_id: a.eventId,
          sequence: a.sequence,
          type: a.type,
          actor: { type: a.actorType, id: a.actorId },
          resource: { type: a.resourceType, id: a.resourceId },
          task_id: a.taskId,
          summary: a.summary,
          created_at: a.createdAt.toISOString(),
        })),
        { nextCursor: page.nextCursor },
      );
    });
  };
}
