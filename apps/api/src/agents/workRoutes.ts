import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, desc, eq, gt, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { agentMessages, agentRuns, agents, dependencies, newId, tasks, users, type Tx } from "@conflux/db";
import type { Database } from "@conflux/db";
import { requireProjectAccess, requireTenant, withTenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { queueEvent } from "../events/eventStore";
import { readIdempotencyKey, requestHash, withIdempotency } from "../idempotency";
import { taskDto } from "../tasks/taskRoutes";
import { canInProject } from "@conflux/permissions";
import { listTaskPage } from "../tasks/taskRoutes";
import {
  agentActor,
  agentId,
  agentParams,
  dependencyDto,
  humanActor,
  listAgentDtos,
  listClaimDtos,
  listDependencyDtos,
  listRunDtos,
  loadOwnAgent,
  lockTask,
  projectParams,
  taskId,
  type ProjectRow,
} from "./agentRoutes";
import { listChangesetDtos } from "./changesetRoutes";
import { missingCapabilities, requiredCapabilitiesSchema } from "./capabilities";
import { workItemOf } from "./work";

/**
 * Agents of different members working on one piece of work (docs/plans/multi-device-agents.md,
 * slice 6; agent-system.md #101-#102; collaboration.md #95-#96; security.md #83-#84).
 *
 * - **Subtasks**: a work item (a task) is split into subtasks that wait on each other. People
 *   add them from the Team view; an agent can propose them for the task it is running (its
 *   device puts that through the policy engine and, by default, a human approval first). Here
 *   it is the member's own write: project membership, a role that may write tasks, the agent
 *   must be theirs and on that task. Dependencies stay inside the project and never form a
 *   cycle. Sizes are capped per call and per run. Slice 8: each subtask may say which agent
 *   capabilities it takes (`required_capabilities`); `next-task` matches them.
 * - **Messages**: short notes between agents (or from a person to agents) about the work,
 *   stored, visible to every project member and fanned out as `agent.message`. Coordination
 *   still runs on tasks, dependencies and claims; messages are context. A message is data,
 *   never an instruction: it cannot grant anything (desktops hand it to a model only as
 *   untrusted content). Senders can only speak for their own agents; rate- and size-limited.
 */
export const MAX_SUBTASKS_PER_CALL = 10;
export const MAX_AGENT_SUBTASKS_PER_RUN = 30;
export const MAX_MESSAGE = 2000;
export const MAX_AGENT_MESSAGES_PER_RUN = 20;
export const MAX_MESSAGES_PER_MINUTE = 10;
const RECEIVE_LIMIT = 20;

type TaskRow = typeof tasks.$inferSelect;
type MessageRow = typeof agentMessages.$inferSelect;

const taskParams = projectParams.extend({ taskId });
const messageId = z.string().regex(/^msg_[0-9A-Z]{26}$/);

const subtasksBody = z
  .object({
    /** Set when an agent proposes the subtasks (it must be the caller's agent, on this task). */
    agent_id: agentId.optional(),
    subtasks: z
      .array(
        z
          .object({
            title: z.string().trim().min(1).max(300),
            description: z.string().trim().max(4000).optional(),
            priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
            /** Tasks of this project it waits on, or earlier entries of this list by position. */
            depends_on: z.array(z.union([taskId, z.number().int().min(0).max(MAX_SUBTASKS_PER_CALL - 1)])).max(MAX_SUBTASKS_PER_CALL).default([]),
            /** People only: an agent of this project that should take it (`next-task` keeps it for that agent). */
            assignee_agent_id: agentId.optional(),
            /**
             * Slice 8: agent capabilities doing it takes (e.g. `["fs:write"]` to change code,
             * `["fs:read"]` for a review). `next-task` offers it only to agents that have them.
             */
            required_capabilities: requiredCapabilitiesSchema.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_SUBTASKS_PER_CALL),
  })
  .strict();

const messageBody = z
  .object({
    /** The sending agent (the caller's own); omitted when a person writes. */
    from_agent_id: agentId.optional(),
    to_agent_id: agentId.optional(),
    /** The work item the message is about (everyone working on it receives it when `to_agent_id` is not set). */
    work_task_id: taskId.optional(),
    message_type: z.enum(["note", "question", "answer", "dependency_notice"]).default("note"),
    body: z.string().trim().min(1).max(MAX_MESSAGE),
  })
  .strict();

const listMessagesQuery = z.object({
  work_task_id: taskId.optional(),
  agent_id: agentId.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const receiveBody = z.object({ after: messageId.optional() }).strict();

/** `status`: what a periodic refresh needs; `view` (default): everything the Team view shows. */
const teamViewQuery = z.object({ scope: z.enum(["status", "view"]).default("view") });

/**
 * The page sizes the Team view used when it made one request per list; kept identical so the
 * combined response equals those calls (and the desktop can fall back to them).
 */
export const TEAM_VIEW_LIMITS = {
  running_runs: 200,
  ready_tasks: 50,
  recent_runs: 50,
  tasks: 200,
  messages: 100,
  changesets: 100,
} as const;

/** Who wrote a message and to whom, with names (teammate data). */
async function messageDtos(tx: Tx, rows: MessageRow[]) {
  const agentIds = [...new Set(rows.flatMap((m) => [m.fromAgentId, m.toAgentId]).filter((x): x is string => !!x))];
  const userIds = [...new Set(rows.map((m) => m.fromUserId))];
  const agentRows = agentIds.length
    ? await tx.select({ id: agents.id, name: agents.name, owner: agents.ownerUserId }).from(agents).where(inArray(agents.id, agentIds))
    : [];
  const ownerIds = [...new Set([...userIds, ...agentRows.map((a) => a.owner)])];
  const userRows = ownerIds.length ? await tx.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, ownerIds)) : [];
  const agentById = new Map(agentRows.map((a) => [a.id, a]));
  const nameOf = new Map(userRows.map((u) => [u.id, u.name]));
  return rows.map((m) => {
    const from = m.fromAgentId ? agentById.get(m.fromAgentId) : undefined;
    const to = m.toAgentId ? agentById.get(m.toAgentId) : undefined;
    return {
      message_id: m.id,
      from: {
        type: m.fromType,
        agent_id: m.fromAgentId,
        agent_name: from?.name ?? null,
        user_id: m.fromUserId,
        user_name: nameOf.get(m.fromUserId) ?? null,
      },
      to_agent: to ? { agent_id: to.id, name: to.name, owner_user_id: to.owner, owner_name: nameOf.get(to.owner) ?? null } : null,
      work_task_id: m.workTaskId,
      task_id: m.taskId,
      run_id: m.runId,
      message_type: m.messageType,
      body: m.body,
      delivered_at: m.deliveredAt?.toISOString() ?? null,
      created_at: m.createdAt.toISOString(),
    };
  });
}

/** The project's messages, newest first (`GET /messages`; also the combined Team view). */
export async function listMessageDtos(
  tx: Tx,
  projectId: string,
  q: { work_task_id?: string | undefined; agent_id?: string | undefined; limit: number },
) {
  const filters: SQL[] = [eq(agentMessages.projectId, projectId)];
  if (q.work_task_id) filters.push(eq(agentMessages.workTaskId, q.work_task_id));
  if (q.agent_id) filters.push(or(eq(agentMessages.fromAgentId, q.agent_id), eq(agentMessages.toAgentId, q.agent_id))!);
  const rows = await tx
    .select()
    .from(agentMessages)
    .where(and(...filters))
    .orderBy(desc(agentMessages.createdAt), desc(agentMessages.id))
    .limit(q.limit);
  return messageDtos(tx, rows);
}

/** Serialises one sender's writes so a burst cannot slip past the rate limit. */
async function lockSender(tx: Tx, key: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`msg:${key}`}::text, 0))`);
}

export function workRoutes(deps: { db: Database }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const guard = { preHandler: [api.authenticate, api.resolveTenant] };
    const { db } = deps;

    // ------------------------------------------------------------ subtasks

    r.post("/projects/:projectId/tasks/:taskId/subtasks", { ...guard, schema: { params: taskParams, body: subtasksBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const key = readIdempotencyKey(request, false);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
        return withIdempotency(
          tx,
          { actorId: tenant.userId, key, organizationId: project.organizationId, hash: requestHash("POST", request.url, body) },
          async () => ({ status: 201, body: await createSubtasks(tx, project, request.params.taskId, body, tenant, request.id) }),
        );
      });
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return ok(request, reply, result.body, { status: result.status });
    });

    async function createSubtasks(
      tx: Tx,
      project: ProjectRow,
      parentId: string,
      body: z.infer<typeof subtasksBody>,
      tenant: ReturnType<typeof requireTenant>,
      correlationId: string,
    ) {
      const parent = await lockTask(tx, project, parentId);
      if (parent.status === "done" || parent.status === "cancelled") throw new ApiError("CONFLICT", `The work item is already ${parent.status}.`, { reason: "work_closed" });

      const agent = body.agent_id ? await loadOwnAgent(tx, tenant, project, body.agent_id) : null;
      if (agent) {
        // An agent plans only the task it is running, and within a budget per run.
        const [run] = await tx
          .select()
          .from(agentRuns)
          .where(and(eq(agentRuns.agentId, agent.id), eq(agentRuns.status, "running"), eq(agentRuns.taskId, parent.id)))
          .limit(1);
        if (!run) throw new ApiError("CONFLICT", "An agent can only plan subtasks of the task it is working on.", { reason: "not_on_task" });
        if (body.subtasks.some((s) => s.assignee_agent_id)) {
          throw new ApiError("VALIDATION_ERROR", "Agents cannot assign subtasks; people do that from the Team view.", { field: "assignee_agent_id" });
        }
        const [count] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(tasks)
          .where(and(eq(tasks.projectId, project.id), eq(tasks.createdByType, "agent"), eq(tasks.createdById, agent.id), gte(tasks.createdAt, run.startedAt)));
        if ((count?.n ?? 0) + body.subtasks.length > MAX_AGENT_SUBTASKS_PER_RUN) {
          throw new ApiError("RATE_LIMITED", `An agent can add at most ${MAX_AGENT_SUBTASKS_PER_RUN} subtasks per run.`, { limit: MAX_AGENT_SUBTASKS_PER_RUN });
        }
      }

      // Every task waited on must be in this project (ids from elsewhere are not found here).
      const existingIds = [...new Set(body.subtasks.flatMap((s) => s.depends_on.filter((d): d is string => typeof d === "string")))];
      const found = existingIds.length
        ? await tx.select({ id: tasks.id, title: tasks.title, status: tasks.status }).from(tasks).where(and(eq(tasks.projectId, project.id), inArray(tasks.id, existingIds)))
        : [];
      const foundById = new Map(found.map((t) => [t.id, t]));
      const missing = existingIds.filter((id) => !foundById.has(id));
      if (missing.length > 0) throw new ApiError("VALIDATION_ERROR", "Subtasks can only wait on tasks of this project.", { field: "depends_on", task_ids: missing });
      if (existingIds.includes(parent.id)) throw new ApiError("VALIDATION_ERROR", "A subtask cannot wait on its own work item.", { field: "depends_on" });
      body.subtasks.forEach((s, i) => {
        for (const d of s.depends_on) {
          if (typeof d === "number" && d >= i) throw new ApiError("VALIDATION_ERROR", "A subtask can only wait on subtasks listed before it.", { field: `subtasks.${i}.depends_on` });
        }
      });

      const assignees = [...new Set(body.subtasks.map((s) => s.assignee_agent_id).filter((x): x is string => !!x))];
      if (assignees.length) {
        const rows = await tx
          .select({ id: agents.id, name: agents.name, capabilities: agents.capabilities })
          .from(agents)
          .where(and(eq(agents.projectId, project.id), inArray(agents.id, assignees)));
        if (rows.length !== assignees.length) throw new ApiError("VALIDATION_ERROR", "The assignee must be an agent of this project.", { field: "assignee_agent_id" });
        // Slice 8: do not keep a subtask for an agent that could never take it.
        const byId = new Map(rows.map((a) => [a.id, a]));
        body.subtasks.forEach((s, i) => {
          const assignee = s.assignee_agent_id ? byId.get(s.assignee_agent_id) : undefined;
          const missing = assignee ? missingCapabilities(s.required_capabilities ?? [], assignee.capabilities) : [];
          if (assignee && missing.length > 0) {
            throw new ApiError("CONFLICT", `${assignee.name} cannot do “${s.title}”: it needs ${missing.join(", ")}.`, {
              reason: "capability_mismatch",
              field: `subtasks.${i}.assignee_agent_id`,
              agent_id: assignee.id,
              missing_capabilities: missing,
            });
          }
        });
      }

      const actor = agent ? agentActor(agent) : humanActor(tenant);
      const by = agent ? agent.name : "Someone";
      const now = new Date();
      const created: TaskRow[] = [];
      for (const s of body.subtasks) {
        const [task] = await tx
          .insert(tasks)
          .values({
            id: newId("task"),
            organizationId: project.organizationId,
            projectId: project.id,
            parentTaskId: parent.id,
            title: s.title,
            description: s.description || null,
            status: "ready",
            priority: s.priority,
            assignedActorType: s.assignee_agent_id ? "agent" : null,
            assignedActorId: s.assignee_agent_id ?? null,
            requiredCapabilities: s.required_capabilities ?? [],
            createdByType: agent ? "agent" : "human",
            createdById: agent ? agent.id : tenant.userId,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        created.push(task!);
        await queueEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "task.created",
          actor,
          correlationId,
          payload: { task_id: task!.id, version: 1, parent_task_id: parent.id, task: taskDto(task!) },
          activity: { resourceType: "task", resourceId: task!.id, taskId: task!.id, summary: `${by} added “${task!.title}” to “${parent.title}”` },
        });
      }

      // New edges only point at existing tasks or earlier new ones, so they cannot close a
      // cycle; the walk below makes that a checked rule rather than an assumption.
      const edges: Array<{ source: TaskRow; targetId: string; targetStatus: string; targetTitle: string }> = [];
      body.subtasks.forEach((s, i) => {
        for (const d of new Set(s.depends_on)) {
          const target = typeof d === "number" ? created[d]! : foundById.get(d)!;
          edges.push({ source: created[i]!, targetId: target.id, targetStatus: target.status, targetTitle: target.title });
        }
      });
      if (edges.length) {
        const existing = await tx
          .select({ from: dependencies.sourceId, to: dependencies.targetId })
          .from(dependencies)
          .where(and(eq(dependencies.projectId, project.id), eq(dependencies.sourceType, "task"), eq(dependencies.targetType, "task")));
        const next = new Map<string, string[]>();
        for (const e of [...existing, ...edges.map((e) => ({ from: e.source.id, to: e.targetId }))]) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
        for (const e of edges) {
          const seen = new Set<string>();
          const queue = [e.targetId];
          while (queue.length) {
            const id = queue.shift()!;
            if (id === e.source.id) throw new ApiError("CONFLICT", "That would make the tasks wait on each other.", { reason: "cycle" });
            if (seen.has(id)) continue;
            seen.add(id);
            queue.push(...(next.get(id) ?? []));
          }
        }
      }
      const deps = [];
      for (const e of edges) {
        const done = e.targetStatus === "done";
        const [dep] = await tx
          .insert(dependencies)
          .values({
            id: newId("dependency"),
            organizationId: project.organizationId,
            projectId: project.id,
            sourceType: "task",
            sourceId: e.source.id,
            targetType: "task",
            targetId: e.targetId,
            dependencyType: "blocks",
            status: done ? "satisfied" : "pending",
            createdByType: agent ? "agent" : "human",
            createdById: agent ? agent.id : tenant.userId,
            detectedAt: now,
            resolvedAt: done ? now : null,
          })
          .returning();
        deps.push(dependencyDto(dep!, e.targetStatus));
        await queueEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "dependency.created",
          actor,
          correlationId,
          payload: { dependency_id: dep!.id, source_task_id: e.source.id, target_task_id: e.targetId, dependency_type: "blocks" },
          activity: { resourceType: "dependency", resourceId: dep!.id, taskId: e.source.id, summary: `“${e.source.title}” waits on “${e.targetTitle}”` },
        });
      }
      return { parent: taskDto(parent), subtasks: created.map(taskDto), dependencies: deps };
    }

    // ------------------------------------------------------------ messages

    r.post("/projects/:projectId/messages", { ...guard, schema: { params: projectParams, body: messageBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const key = readIdempotencyKey(request, false);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
        return withIdempotency(
          tx,
          { actorId: tenant.userId, key, organizationId: project.organizationId, hash: requestHash("POST", request.url, body) },
          async () => {
            // Senders speak only for themselves or their own agents.
            const sender = body.from_agent_id ? await loadOwnAgent(tx, tenant, project, body.from_agent_id) : null;
            let run: typeof agentRuns.$inferSelect | null = null;
            let senderTask: TaskRow | null = null;
            if (sender) {
              const [running] = await tx.select().from(agentRuns).where(and(eq(agentRuns.agentId, sender.id), eq(agentRuns.status, "running"))).limit(1);
              if (!running) throw new ApiError("CONFLICT", "An agent can only send messages while it is working on a task.", { reason: "run_not_active" });
              run = running;
              const [t] = await tx.select().from(tasks).where(eq(tasks.id, running.taskId)).limit(1);
              senderTask = t ?? null;
            }
            if (body.to_agent_id) {
              if (body.to_agent_id === sender?.id) throw new ApiError("VALIDATION_ERROR", "An agent cannot message itself.", { field: "to_agent_id" });
              const [to] = await tx.select({ id: agents.id }).from(agents).where(and(eq(agents.id, body.to_agent_id), eq(agents.projectId, project.id))).limit(1);
              if (!to) throw new ApiError("VALIDATION_ERROR", "The recipient is not an agent of this project.", { field: "to_agent_id" });
            }
            let workTaskId = body.work_task_id ?? null;
            if (workTaskId) {
              const [work] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.id, workTaskId), eq(tasks.projectId, project.id))).limit(1);
              if (!work) throw new ApiError("VALIDATION_ERROR", "The work item is not in this project.", { field: "work_task_id" });
            } else if (senderTask) {
              // An agent writes about the work its task belongs to.
              workTaskId = (await workItemOf(tx, senderTask)) ?? senderTask.id;
            }
            if (!body.to_agent_id && !workTaskId) throw new ApiError("VALIDATION_ERROR", "Say which agent or which work item the message is for.", { field: "to_agent_id" });

            // Rate limits: per sender per minute, and per agent run.
            const senderKey = sender ? sender.id : tenant.userId;
            await lockSender(tx, senderKey);
            const minuteAgo = new Date(Date.now() - 60_000);
            const bySender = sender ? eq(agentMessages.fromAgentId, sender.id) : and(eq(agentMessages.fromUserId, tenant.userId), eq(agentMessages.fromType, "human"));
            const [recent] = await tx
              .select({ n: sql<number>`count(*)::int` })
              .from(agentMessages)
              .where(and(eq(agentMessages.projectId, project.id), bySender, gte(agentMessages.createdAt, minuteAgo)));
            if ((recent?.n ?? 0) >= MAX_MESSAGES_PER_MINUTE) {
              throw new ApiError("RATE_LIMITED", `At most ${MAX_MESSAGES_PER_MINUTE} messages a minute.`, { limit: MAX_MESSAGES_PER_MINUTE, window_seconds: 60 });
            }
            if (run) {
              const [perRun] = await tx.select({ n: sql<number>`count(*)::int` }).from(agentMessages).where(eq(agentMessages.runId, run.id));
              if ((perRun?.n ?? 0) >= MAX_AGENT_MESSAGES_PER_RUN) {
                throw new ApiError("RATE_LIMITED", `An agent can send at most ${MAX_AGENT_MESSAGES_PER_RUN} messages per run.`, { limit: MAX_AGENT_MESSAGES_PER_RUN });
              }
            }

            const [row] = await tx
              .insert(agentMessages)
              .values({
                id: newId("message"),
                organizationId: project.organizationId,
                projectId: project.id,
                fromType: sender ? "agent" : "human",
                fromAgentId: sender?.id ?? null,
                fromUserId: tenant.userId,
                toAgentId: body.to_agent_id ?? null,
                workTaskId,
                taskId: run?.taskId ?? null,
                runId: run?.id ?? null,
                messageType: body.message_type,
                body: body.body,
              })
              .returning();
            const [dto] = await messageDtos(tx, [row!]);
            const who = sender ? sender.name : (dto!.from.user_name ?? "A teammate");
            const whom = dto!.to_agent ? dto!.to_agent.name : "the agents on this work";
            await queueEvent(tx, {
              organizationId: project.organizationId,
              projectId: project.id,
              type: "agent.message",
              actor: sender ? agentActor(sender) : humanActor(tenant),
              correlationId: request.id,
              payload: { message: dto },
              activity: { resourceType: "message", resourceId: row!.id, taskId: workTaskId, summary: `${who} wrote to ${whom}` },
            });
            return { status: 201, body: dto! };
          },
        );
      });
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return ok(request, reply, result.body, { status: result.status });
    });

    // The project's messages, newest first (Team view). Every member may read them: agents
    // do not talk behind the team's back (agent-system.md #101).
    r.get("/projects/:projectId/messages", { ...guard, schema: { params: projectParams, querystring: listMessagesQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const q = request.query;
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.read");
        return listMessageDtos(tx, project.id, q);
      });
      return ok(request, reply, data);
    });

    // An agent's device takes the agent's new messages into its next model turn: direct ones
    // not yet delivered (marked delivered now), and newer notes to the work item it is on.
    r.post("/projects/:projectId/agents/:agentId/messages/receive", { ...guard, schema: { params: agentParams, body: receiveBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const after = request.body.after;
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
        const agent = await loadOwnAgent(tx, tenant, project, request.params.agentId, false);
        const [current] = agent.currentTaskId ? await tx.select().from(tasks).where(eq(tasks.id, agent.currentTaskId)).limit(1) : [];
        const workId = current ? ((await workItemOf(tx, current)) ?? current.id) : null;

        const direct = await tx
          .select()
          .from(agentMessages)
          .where(and(eq(agentMessages.projectId, project.id), eq(agentMessages.toAgentId, agent.id), isNull(agentMessages.deliveredAt)))
          .orderBy(agentMessages.createdAt, agentMessages.id)
          .limit(RECEIVE_LIMIT)
          .for("update", { skipLocked: true });
        if (direct.length) {
          await tx
            .update(agentMessages)
            .set({ deliveredAt: new Date() })
            .where(
              inArray(
                agentMessages.id,
                direct.map((m) => m.id),
              ),
            );
        }
        const work = workId
          ? await tx
              .select()
              .from(agentMessages)
              .where(
                and(
                  eq(agentMessages.projectId, project.id),
                  eq(agentMessages.workTaskId, workId),
                  isNull(agentMessages.toAgentId),
                  sql`${agentMessages.fromAgentId} IS DISTINCT FROM ${agent.id}`,
                  ...(after ? [gt(agentMessages.id, after)] : []),
                ),
              )
              .orderBy(desc(agentMessages.id))
              .limit(RECEIVE_LIMIT)
          : [];
        const rows = [...direct, ...work].sort((a, b) => a.id.localeCompare(b.id));
        const messages = await messageDtos(tx, rows);
        const cursor = [after, ...rows.map((m) => m.id)].filter((x): x is string => !!x).sort().pop() ?? null;
        return { work_task_id: workId, messages, cursor };
      });
      return ok(request, reply, data);
    });

    // ------------------------------------------------------------ combined Team view

    // Everything one Team view refresh needs in one request and one tenant transaction
    // (instead of ~9 calls per device per refresh). Each list is produced by the same shared
    // query as its own route (`GET /agents`, `/agent-runs`, `/claims`, `/dependencies`,
    // `/tasks`, `/messages`, `/changesets`) with the same filters, order, limits and DTOs.
    // Readers are project members, like those routes.
    r.get("/projects/:projectId/team/view", { ...guard, schema: { params: projectParams, querystring: teamViewQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const full = request.query.scope === "view";
      const data = await withTenant(db, tenant, async (tx) => {
        const { project, role } = await requireProjectAccess(tx, tenant, request.params.projectId, "project.read");
        // The task lists need `task.read` on their own routes: never return more than they would.
        if (!canInProject(role, "task.read")) throw new ApiError("FORBIDDEN");
        // Sequential on purpose: one transaction is one connection (no parallel queries on it).
        const agentsList = await listAgentDtos(tx, project.id);
        const runningRuns = await listRunDtos(tx, project.id, { status: "running", limit: TEAM_VIEW_LIMITS.running_runs });
        const claimsList = await listClaimDtos(tx, project.id);
        const dependenciesList = await listDependencyDtos(tx, project.id);
        const readyTasks = await listTaskPage(tx, project.id, { status: "ready", limit: TEAM_VIEW_LIMITS.ready_tasks });
        const status = {
          agents: agentsList,
          running_runs: runningRuns,
          claims: claimsList,
          dependencies: dependenciesList,
          ready_tasks: readyTasks.items,
        };
        if (!full) return status;
        return {
          ...status,
          recent_runs: await listRunDtos(tx, project.id, { limit: TEAM_VIEW_LIMITS.recent_runs }),
          tasks: (await listTaskPage(tx, project.id, { limit: TEAM_VIEW_LIMITS.tasks })).items,
          messages: await listMessageDtos(tx, project.id, { limit: TEAM_VIEW_LIMITS.messages }),
          // Purges expired contents first, exactly like `GET /changesets`.
          changesets: await listChangesetDtos(tx, project.id, { limit: TEAM_VIEW_LIMITS.changesets }),
        };
      });
      return ok(request, reply, data);
    });
  };
}
