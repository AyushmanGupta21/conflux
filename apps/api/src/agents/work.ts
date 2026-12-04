import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { agentRuns, agents, claims, dependencies, projects, runChangesets, tasks, users, type Tx } from "@conflux/db";
import { agentCanDo } from "./capabilities";
import { MAX_WORK_CHANGESETS, retentionDue } from "./changesets";

/**
 * One piece of work shared by several agents (docs/plans/multi-device-agents.md, slice 6).
 *
 * A work item is a task with subtasks (`parent_task_id`); subtasks wait on each other through
 * `dependencies`. When an agent starts a subtask it gets the picture it needs to continue
 * where its teammates' agents left off (collaboration.md #102: their results, changes and
 * dependency signals — not their reasoning): the work item, how the other subtasks stand, and
 * for every finished task it waits on, who finished it, the summary they left and the files
 * their run changed.
 *
 * Slice 7: when the project shares agents' changes between devices, it also says which
 * changesets carry the upstream code: per finished upstream task (`upstream[].changeset`), and
 * for the whole chain this task builds on (`changesets`, see `workChangesets`), so the
 * agent's device can apply them before the agent starts.
 *
 * Everything returned here was written by teammates or their agents: clients show it as text
 * and give it to a model only as untrusted content.
 */
export const MAX_UPSTREAM = 20;
export const MAX_UPSTREAM_FILES = 50;
export const MAX_SIBLINGS = 50;
export const MAX_WORK_DESCRIPTION = 4000;
export const MAX_WAITING = 10;

type TaskRow = typeof tasks.$inferSelect;

const capText = (s: string | null, max: number): string | null => (s === null ? null : s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** The work item a task belongs to: its parent, or the task itself when it has subtasks. */
export async function workItemOf(tx: Tx, task: Pick<TaskRow, "id" | "parentTaskId" | "projectId">): Promise<string | null> {
  if (task.parentTaskId) return task.parentTaskId;
  const [child] = await tx.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.parentTaskId, task.id), eq(tasks.projectId, task.projectId))).limit(1);
  return child ? task.id : null;
}

/** Who an agent is, for people and models: name plus its owner's display name. */
export async function agentRefs(tx: Tx, ids: string[]) {
  if (ids.length === 0) return new Map<string, { agent_id: string; name: string; owner_user_id: string; owner_name: string | null }>();
  const rows = await tx
    .select({ id: agents.id, name: agents.name, owner: agents.ownerUserId, ownerName: users.displayName })
    .from(agents)
    .leftJoin(users, eq(users.id, agents.ownerUserId))
    .where(inArray(agents.id, ids));
  return new Map(rows.map((r) => [r.id, { agent_id: r.id, name: r.name, owner_user_id: r.owner, owner_name: r.ownerName }]));
}

/**
 * What an agent starting `task` should know about the shared work around it: the work item
 * (title, description), the other subtasks and who is on them, and the finished tasks it
 * waits on with their results.
 */
export async function workContext(tx: Tx, projectId: string, task: TaskRow) {
  const workId = await workItemOf(tx, task);
  const [work] = workId && workId !== task.id ? await tx.select().from(tasks).where(and(eq(tasks.id, workId), eq(tasks.projectId, projectId))).limit(1) : [];

  const siblingRows =
    work !== undefined
      ? await tx
          .select()
          .from(tasks)
          .where(and(eq(tasks.projectId, projectId), eq(tasks.parentTaskId, work.id), ne(tasks.id, task.id)))
          .orderBy(asc(tasks.createdAt), asc(tasks.id))
          .limit(MAX_SIBLINGS)
      : [];

  // Finished tasks this one waits on (satisfied, or their target is done).
  const upstreamRows = await tx
    .select({ target: tasks })
    .from(dependencies)
    .innerJoin(tasks, eq(tasks.id, dependencies.targetId))
    .where(and(eq(dependencies.projectId, projectId), eq(dependencies.sourceType, "task"), eq(dependencies.sourceId, task.id), eq(tasks.status, "done")))
    .orderBy(asc(tasks.completedAt), asc(tasks.id))
    .limit(MAX_UPSTREAM);

  const [project] = await tx.select({ share: projects.shareAgentChanges }).from(projects).where(eq(projects.id, projectId)).limit(1);
  const sharing = project?.share ?? false;

  const upstream = [];
  for (const { target } of upstreamRows) {
    // The run that finished it (none when a person marked it done).
    const [run] = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.taskId, target.id), eq(agentRuns.status, "completed")))
      .orderBy(desc(agentRuns.endedAt))
      .limit(1);
    const files = run
      ? await tx
          .selectDistinct({ key: claims.resourceKey })
          .from(claims)
          .where(and(eq(claims.runId, run.id), eq(claims.resourceType, "file")))
          .orderBy(asc(claims.resourceKey))
          .limit(MAX_UPSTREAM_FILES)
      : [];
    const [changeset] =
      run && sharing
        ? await tx
            .select({ id: runChangesets.id, fileCount: runChangesets.fileCount, withheldCount: sql<number>`jsonb_array_length(${runChangesets.withheld})` })
            .from(runChangesets)
            .where(and(eq(runChangesets.runId, run.id), sql`${runChangesets.expiresAt} IS NULL`, sql`NOT ${retentionDue("run_changesets")}`))
            .limit(1)
        : [];
    upstream.push({ target, run: run ?? null, files: files.map((f) => f.key), changeset: changeset ?? null });
  }
  const upstreamChangesets = sharing && work ? await workChangesets(tx, projectId, task.id, work.id) : [];
  // Slice 7, phase 2: a run that continues a handoff also gets the code the earlier runs of
  // this same task shared before they handed it off (`partial`), after what it builds on.
  const changesets = [...upstreamChangesets, ...(sharing ? await handoffChangesets(tx, projectId, task.id) : [])];

  const agentIds = new Set<string>();
  for (const u of upstream) if (u.run) agentIds.add(u.run.agentId);
  for (const c of changesets) agentIds.add(c.agent_id);
  for (const s of siblingRows) if (s.assignedActorType === "agent" && s.assignedActorId) agentIds.add(s.assignedActorId);
  const refs = await agentRefs(tx, [...agentIds]);

  return {
    work_item: work ? { task_id: work.id, title: work.title, description: capText(work.description, MAX_WORK_DESCRIPTION), status: work.status } : null,
    siblings: siblingRows.map((s) => ({
      task_id: s.id,
      title: s.title,
      status: s.status,
      agent: s.assignedActorType === "agent" && s.assignedActorId ? (refs.get(s.assignedActorId) ?? null) : null,
    })),
    upstream: upstream.map(({ target, run, files, changeset }) => ({
      task_id: target.id,
      title: target.title,
      status: target.status,
      completed_by: run ? (refs.get(run.agentId) ?? null) : null,
      run_id: run?.id ?? null,
      summary: run?.summary ?? null,
      files,
      completed_at: target.completedAt?.toISOString() ?? null,
      // Slice 7: the code that run shared (fetch it with GET /changesets/{id}), if any.
      changeset: changeset ? { changeset_id: changeset.id, file_count: changeset.fileCount, withheld_count: Number(changeset.withheldCount) } : null,
    })),
    // Slice 7: every changeset of a completed run on a task this one builds on (directly or
    // through other subtasks of the work item), oldest completion first. Apply in this order.
    changesets: changesets.map((c) => ({
      changeset_id: c.changeset_id,
      run_id: c.run_id,
      task_id: c.task_id,
      title: c.title,
      completed_by: refs.get(c.agent_id) ?? null,
      kind: c.kind,
      file_count: c.file_count,
      withheld_count: Number(c.withheld_count),
      completed_at: new Date(c.completed_at).toISOString(),
    })),
  };
}

/**
 * The changesets `taskId` builds on inside work item `workId`: the subtasks it waits on,
 * transitively through `dependencies` (only edges between subtasks of the work item are
 * followed), and of each the changeset of its completed run. Ordered by when the run
 * completed (oldest first); at most MAX_WORK_CHANGESETS, the most recent ones when there are
 * more. Expired changesets are left out.
 */
async function workChangesets(tx: Tx, projectId: string, taskId: string, workId: string) {
  const result = await tx.execute<{
    changeset_id: string;
    run_id: string;
    task_id: string;
    title: string;
    agent_id: string;
    kind: string;
    file_count: number;
    withheld_count: number;
    completed_at: Date | string;
  }>(sql`
    WITH RECURSIVE ancestors(id) AS (
      SELECT d.target_id FROM dependencies d JOIN tasks t ON t.id = d.target_id
      WHERE d.project_id = ${projectId} AND d.source_type = 'task' AND d.target_type = 'task'
        AND d.source_id = ${taskId} AND t.parent_task_id = ${workId}
      UNION
      SELECT d.target_id FROM ancestors a
      JOIN dependencies d ON d.source_id = a.id AND d.project_id = ${projectId} AND d.source_type = 'task' AND d.target_type = 'task'
      JOIN tasks t ON t.id = d.target_id AND t.parent_task_id = ${workId}
    )
    SELECT * FROM (
      SELECT c.id AS changeset_id, c.run_id, c.task_id, t.title, c.agent_id, c.kind, c.file_count,
             jsonb_array_length(c.withheld) AS withheld_count, r.ended_at AS completed_at
      FROM run_changesets c
      JOIN agent_runs r ON r.id = c.run_id AND r.status = 'completed'
      JOIN tasks t ON t.id = c.task_id
      WHERE c.project_id = ${projectId} AND c.task_id IN (SELECT id FROM ancestors)
        AND c.expires_at IS NULL AND NOT ${retentionDue("c")}
      ORDER BY r.ended_at DESC, c.id DESC
      LIMIT ${MAX_WORK_CHANGESETS}
    ) recent
    ORDER BY completed_at ASC, changeset_id ASC`);
  return result.rows;
}

/**
 * The `partial` changesets of runs that worked on `taskId` and handed it back without
 * completing it (stopped, failed, abandoned): each holds the code its run wrote before the
 * handoff, on top of the previous one. Oldest first, at most MAX_WORK_CHANGESETS (the most
 * recent). Expired changesets are left out. A device applies them after the upstream ones, so
 * an agent picking the task up on another device continues from the code, not just the note.
 */
async function handoffChangesets(tx: Tx, projectId: string, taskId: string) {
  const result = await tx.execute<{
    changeset_id: string;
    run_id: string;
    task_id: string;
    title: string;
    agent_id: string;
    kind: string;
    file_count: number;
    withheld_count: number;
    completed_at: Date | string;
  }>(sql`
    SELECT * FROM (
      SELECT c.id AS changeset_id, c.run_id, c.task_id, t.title, c.agent_id, c.kind, c.file_count,
             jsonb_array_length(c.withheld) AS withheld_count, coalesce(r.ended_at, c.created_at) AS completed_at
      FROM run_changesets c
      JOIN agent_runs r ON r.id = c.run_id AND r.status IN ('handed_off', 'abandoned', 'failed', 'cancelled')
      JOIN tasks t ON t.id = c.task_id
      WHERE c.project_id = ${projectId} AND c.task_id = ${taskId} AND c.kind = 'partial'
        AND c.expires_at IS NULL AND NOT ${retentionDue("c")}
      ORDER BY coalesce(r.ended_at, c.created_at) DESC, c.id DESC
      LIMIT ${MAX_WORK_CHANGESETS}
    ) recent
    ORDER BY completed_at ASC, changeset_id ASC`);
  return result.rows;
}

export type WorkContext = Awaited<ReturnType<typeof workContext>>;

/**
 * When nothing is ready for `agentId`: the tasks it could take (slice 8: that its
 * capabilities cover) once what they wait on is done, and what that is (with the agent on it, if any). Lets a keep-working agent say what
 * it waits for and wait, instead of going idle or spinning.
 */
export async function waitingOn(tx: Tx, projectId: string, agentId: string) {
  const candidates = await tx
    .select({ id: tasks.id, title: tasks.title })
    .from(tasks)
    .where(
      and(
        eq(tasks.projectId, projectId),
        eq(tasks.status, "ready"),
        sql`(${tasks.assignedActorId} IS NULL OR (${tasks.assignedActorType} = 'agent' AND ${tasks.assignedActorId} = ${agentId}))`,
        // Slice 8: only tasks this agent could take (its capabilities cover the requirement).
        agentCanDo(agentId),
        sql`EXISTS (
          SELECT 1 FROM dependencies d JOIN tasks t ON t.id = d.target_id
          WHERE d.project_id = ${projectId} AND d.source_type = 'task' AND d.source_id = ${tasks.id}
            AND d.status = 'pending' AND t.status NOT IN ('done', 'cancelled'))`,
      ),
    )
    .orderBy(sql`CASE ${tasks.priority} WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC`, asc(tasks.createdAt))
    .limit(MAX_WAITING);
  if (candidates.length === 0) return [];
  const blockers = await tx
    .select({ source: dependencies.sourceId, target: tasks })
    .from(dependencies)
    .innerJoin(tasks, eq(tasks.id, dependencies.targetId))
    .where(
      and(
        eq(dependencies.projectId, projectId),
        eq(dependencies.sourceType, "task"),
        inArray(
          dependencies.sourceId,
          candidates.map((c) => c.id),
        ),
        eq(dependencies.status, "pending"),
        sql`${tasks.status} NOT IN ('done', 'cancelled')`,
      ),
    )
    .orderBy(asc(tasks.createdAt));
  const refs = await agentRefs(
    tx,
    blockers.filter((b) => b.target.assignedActorType === "agent" && b.target.assignedActorId).map((b) => b.target.assignedActorId!),
  );
  return candidates.map((c) => ({
    task_id: c.id,
    title: c.title,
    waits_on: blockers
      .filter((b) => b.source === c.id)
      .map((b) => ({
        task_id: b.target.id,
        title: b.target.title,
        status: b.target.status,
        agent: b.target.assignedActorType === "agent" && b.target.assignedActorId ? (refs.get(b.target.assignedActorId) ?? null) : null,
      })),
  }));
}
