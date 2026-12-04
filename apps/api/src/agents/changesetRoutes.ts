import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, asc, desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { agentRuns, claims, newId, runChangesetFiles, runChangesets, tasks, type Database, type Tx } from "@conflux/db";
import { requireProjectAccess, requireTenant, withTenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { queueEvent } from "../events/eventStore";
import { readIdempotencyKey, requestHash, withIdempotency } from "../idempotency";
import { agentActor, loadOwnAgent, projectParams, relativePath, runId, taskId } from "./agentRoutes";
import {
  CHANGESET_RETENTION_DAYS,
  CHANGESET_UPLOAD_GRACE_MS,
  MAX_CHANGESET_BODY_BYTES,
  MAX_CHANGESET_FILES,
  MAX_CHANGESET_TEXT_BYTES,
  MAX_CHANGESET_TOTAL_BYTES,
  MAX_CHANGESET_WITHHELD,
  WITHHELD_REASONS,
  changesetPathProblem,
  isExecSensitive,
  isSensitiveFileName,
  purgeExpiredChangesets,
  secretKind,
} from "./changesets";
import { agentRefs, workItemOf } from "./work";

/**
 * Changesets between devices (docs/plans/multi-device-agents.md, slice 7; collaboration.md
 * #143-#146; security.md #201, #235).
 *
 * An agent's run changes files on its member's device. So a teammate's agent can build on
 * that code without a git remote, the device uploads what changed (each file before and
 * after) **before** it finishes the run; downstream agents get it through `work.changesets`
 * in their start response and their devices apply it to their own checkout.
 *
 * The server is a relay with rules, never an executor:
 * - only the member who owns the run's agent uploads, once per run, while the run is going
 *   or up to 24 h after it completed (a retry);
 * - every file must have been claimed by that run (the claim is the agent's declared
 *   ownership of the file); paths are checked for anything that could escape or hurt the
 *   receiving checkout; texts are hashed here (a mismatching client hash is refused),
 *   capped, checked for obvious secrets and stored gzip-compressed;
 * - the project can turn sharing off (owners and admins);
 * - contents are never put into events, activity, logs or idempotency records; readers are
 *   project members (viewers included: nothing an agent shares is hidden from the team);
 * - contents are dropped 30 days after the work item is done (`410` with the metadata).
 */
const changesetId = z.string().regex(/^chs_[0-9A-Z]{26}$/);
const runParams = projectParams.extend({ runId });
const changesetParams = projectParams.extend({ changesetId });

const changesetPath = relativePath.superRefine((path, ctx) => {
  const problem = changesetPathProblem(path);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});
const sha256 = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/)
  .transform((s) => s.toLowerCase());
// Characters bound bytes from below, so this is a cheap first cap; bytes are checked below.
const text = z.string().max(MAX_CHANGESET_TEXT_BYTES);

const fileBody = z
  .object({
    path: changesetPath,
    op: z.enum(["create", "modify", "delete"]),
    /** The file before the run (modify, delete). */
    base_text: text.optional(),
    /** The file after the run (create, modify). */
    after_text: text.optional(),
    /** Optional client hashes of the UTF-8 bytes; the server recomputes them and refuses a mismatch. */
    base_sha256: sha256.optional(),
    after_sha256: sha256.optional(),
  })
  .strict();

const uploadBody = z
  .object({
    kind: z.enum(["complete", "partial"]),
    base_commit: z
      .string()
      .regex(/^[0-9a-fA-F]{7,64}$/)
      .transform((s) => s.toLowerCase())
      .optional(),
    files: z.array(fileBody).max(MAX_CHANGESET_FILES),
    /** Files the device did not upload (sensitive, secret, too large, binary, …): path and reason only. */
    withheld: z
      .array(z.object({ path: changesetPath, reason: z.enum(WITHHELD_REASONS) }).strict())
      .max(MAX_CHANGESET_WITHHELD)
      .default([]),
  })
  .strict();

const listQuery = z.object({
  task_id: taskId.optional(),
  work_task_id: taskId.optional(),
  run_id: runId.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

type ChangesetRow = typeof runChangesets.$inferSelect;
type UploadBody = z.infer<typeof uploadBody>;

interface PreparedText {
  sha256: string;
  gz: Buffer;
  bytes: number;
}
interface PreparedFile {
  path: string;
  op: "create" | "modify" | "delete";
  base: PreparedText | null;
  after: PreparedText | null;
  size: number;
  execSensitive: boolean;
}

const invalid = (message: string, details: Record<string, unknown>) => new ApiError("VALIDATION_ERROR", message, details);

function prepareText(value: string, claimed: string | undefined, field: string, path: string): PreparedText {
  if (value.includes("\u0000")) throw invalid("Binary files are not shared; withhold them.", { reason: "binary", field, path });
  const raw = Buffer.from(value, "utf8");
  if (raw.length > MAX_CHANGESET_TEXT_BYTES) {
    throw invalid(`A file can be at most ${MAX_CHANGESET_TEXT_BYTES} bytes; withhold larger files.`, { reason: "too_large", field, path, limit: MAX_CHANGESET_TEXT_BYTES });
  }
  const digest = createHash("sha256").update(raw).digest("hex");
  if (claimed !== undefined && claimed !== digest) throw invalid("The file does not match its sha256.", { reason: "sha_mismatch", field, path });
  return { sha256: digest, gz: gzipSync(raw), bytes: raw.length };
}

/** Everything that can be checked without the database. Throws 400 on the first problem. */
function prepareFiles(body: UploadBody): { files: PreparedFile[]; totalBytes: number } {
  const seen = new Set<string>();
  for (const [i, path] of [...body.files.map((f) => f.path), ...body.withheld.map((w) => w.path)].entries()) {
    const key = path.toLowerCase();
    if (seen.has(key)) throw invalid("Each file can be listed only once.", { reason: "duplicate_path", path, index: i });
    seen.add(key);
  }
  let totalBytes = 0;
  const files = body.files.map((f, i): PreparedFile => {
    const field = `files.${i}`;
    if (isSensitiveFileName(f.path)) throw invalid("Sensitive files are never shared; withhold them.", { reason: "sensitive_path", field, path: f.path });
    const needsBase = f.op !== "create";
    const needsAfter = f.op !== "delete";
    if (needsBase !== (f.base_text !== undefined) || (!needsBase && f.base_sha256 !== undefined)) {
      throw invalid(needsBase ? `A ${f.op} needs base_text.` : "A create has no base_text.", { field: `${field}.base_text`, path: f.path });
    }
    if (needsAfter !== (f.after_text !== undefined) || (!needsAfter && f.after_sha256 !== undefined)) {
      throw invalid(needsAfter ? `A ${f.op} needs after_text.` : "A delete has no after_text.", { field: `${field}.after_text`, path: f.path });
    }
    for (const [name, value] of [
      ["base_text", f.base_text],
      ["after_text", f.after_text],
    ] as const) {
      const kind = value === undefined ? null : secretKind(value);
      // The kind of credential only: the match itself is never echoed or logged.
      if (kind) throw invalid("The file contains a credential; withhold it.", { reason: "secret_content", field: `${field}.${name}`, path: f.path, kind });
    }
    const base = f.base_text !== undefined ? prepareText(f.base_text, f.base_sha256, `${field}.base_text`, f.path) : null;
    const after = f.after_text !== undefined ? prepareText(f.after_text, f.after_sha256, `${field}.after_text`, f.path) : null;
    totalBytes += (base?.bytes ?? 0) + (after?.bytes ?? 0);
    if (totalBytes > MAX_CHANGESET_TOTAL_BYTES) {
      throw invalid(`A changeset can carry at most ${MAX_CHANGESET_TOTAL_BYTES} bytes of text.`, { reason: "too_large", limit: MAX_CHANGESET_TOTAL_BYTES });
    }
    return { path: f.path, op: f.op, base, after, size: (after ?? base)!.bytes, execSensitive: isExecSensitive(f.path) };
  });
  return { files, totalBytes };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Metadata of a changeset (no file contents). `ref` is the task retention counts from. */
function metaDto(
  c: ChangesetRow,
  ref: { status: string; completedAt: Date | null; updatedAt: Date } | null,
  agent: { agent_id: string; name: string; owner_user_id: string; owner_name: string | null } | null,
) {
  const closed = ref && (ref.status === "done" || ref.status === "cancelled") ? (ref.completedAt ?? ref.updatedAt) : null;
  const expiresAt = c.expiresAt ?? (closed ? new Date(closed.getTime() + CHANGESET_RETENTION_DAYS * DAY_MS) : null);
  return {
    changeset_id: c.id,
    run_id: c.runId,
    task_id: c.taskId,
    work_task_id: c.workTaskId,
    agent: agent ?? { agent_id: c.agentId, name: null, owner_user_id: c.ownerUserId, owner_name: null },
    kind: c.kind,
    file_count: c.fileCount,
    withheld_count: c.withheld.length,
    total_bytes: c.totalBytes,
    base_commit: c.baseCommit,
    withheld: c.withheld,
    created_at: c.createdAt.toISOString(),
    // When the contents are (or were) dropped: 30 days after the work item is done.
    expires_at: expiresAt?.toISOString() ?? null,
    expired: c.expiresAt !== null,
  };
}

/** Changesets with the task retention counts from (the work item, or the task itself). */
async function loadMeta(tx: Tx, where: SQL, limit: number) {
  const rows = await tx
    .select({ c: runChangesets, ref: { status: tasks.status, completedAt: tasks.completedAt, updatedAt: tasks.updatedAt } })
    .from(runChangesets)
    .leftJoin(tasks, eq(tasks.id, sql`coalesce(${runChangesets.workTaskId}, ${runChangesets.taskId})`))
    .where(where)
    .orderBy(desc(runChangesets.createdAt), desc(runChangesets.id))
    .limit(limit);
  const refs = await agentRefs(tx, [...new Set(rows.map((r) => r.c.agentId))]);
  return rows.map((r) => ({ row: r.c, dto: metaDto(r.c, r.ref, refs.get(r.c.agentId) ?? null) }));
}

export type ListChangesetsQuery = z.infer<typeof listQuery>;

/**
 * Metadata of the project's changesets (no contents), newest first (`GET /changesets`; also
 * the combined Team view). Expired contents are purged first, in the caller's tenant
 * transaction; the caller has already checked project access in it.
 */
export async function listChangesetDtos(
  tx: Tx,
  projectId: string,
  q: { task_id?: string | undefined; work_task_id?: string | undefined; run_id?: string | undefined; limit: number },
) {
  await purgeExpiredChangesets(tx, projectId);
  const filters: SQL[] = [eq(runChangesets.projectId, projectId)];
  if (q.task_id) filters.push(eq(runChangesets.taskId, q.task_id));
  if (q.work_task_id) filters.push(eq(runChangesets.workTaskId, q.work_task_id));
  if (q.run_id) filters.push(eq(runChangesets.runId, q.run_id));
  return (await loadMeta(tx, and(...filters)!, q.limit)).map((m) => m.dto);
}

const unzip = (value: Uint8Array | null): string | null =>
  value === null ? null : gunzipSync(Buffer.from(value), { maxOutputLength: MAX_CHANGESET_TEXT_BYTES }).toString("utf8");

export function changesetRoutes(deps: { db: Database }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const guard = { preHandler: [api.authenticate, api.resolveTenant] };
    const { db } = deps;

    // Upload what a run changed. The device calls this BEFORE finishing the run as completed,
    // so `task.completed` (which wakes downstream agents) only fires once the code is here.
    r.post(
      "/projects/:projectId/agent-runs/:runId/changeset",
      { ...guard, bodyLimit: MAX_CHANGESET_BODY_BYTES, schema: { params: runParams, body: uploadBody } },
      async (request, reply) => {
        const tenant = requireTenant(request);
        const key = readIdempotencyKey(request, false);
        const body = request.body;
        const prepared = prepareFiles(body);
        const result = await withTenant(db, tenant, async (tx) => {
          const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
          if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
          return withIdempotency(
            tx,
            { actorId: tenant.userId, key, organizationId: project.organizationId, hash: requestHash("POST", request.url, body) },
            async () => {
              // The run row lock serialises uploads of one run (one changeset per run).
              const [run] = await tx
                .select()
                .from(agentRuns)
                .where(and(eq(agentRuns.id, request.params.runId), eq(agentRuns.projectId, project.id)))
                .for("update")
                .limit(1);
              if (!run) throw new ApiError("NOT_FOUND");
              // Only the member who runs the agent speaks for its run.
              const agent = await loadOwnAgent(tx, tenant, project, run.agentId, false);
              if (!project.shareAgentChanges) {
                throw new ApiError("CONFLICT", "Sharing agents' changes between devices is turned off for this project.", { reason: "sharing_disabled" });
              }
              const recentlyCompleted = run.status === "completed" && run.endedAt !== null && Date.now() - run.endedAt.getTime() <= CHANGESET_UPLOAD_GRACE_MS;
              if (run.status !== "running" && !recentlyCompleted) {
                throw new ApiError("CONFLICT", "Changes can be shared while the run is going, or within 24 hours after it completed.", {
                  reason: "run_not_active",
                  run_status: run.status,
                });
              }
              const [existing] = await tx.select({ id: runChangesets.id }).from(runChangesets).where(eq(runChangesets.runId, run.id)).limit(1);
              if (existing) throw new ApiError("CONFLICT", "This run already shared its changes.", { reason: "changeset_exists", changeset_id: existing.id });

              // Every file must be one the run claimed (in any state: claims are released on finish).
              if (prepared.files.length > 0) {
                const claimed = await tx
                  .selectDistinct({ key: sql<string>`lower(${claims.resourceKey})` })
                  .from(claims)
                  .where(and(eq(claims.runId, run.id), eq(claims.projectId, project.id), eq(claims.resourceType, "file")));
                const keys = new Set(claimed.map((c) => c.key));
                const unclaimed = prepared.files.filter((f) => !keys.has(f.path.toLowerCase())).map((f) => f.path);
                if (unclaimed.length > 0) {
                  throw new ApiError("CONFLICT", "Only files this run claimed can be shared.", { reason: "unclaimed_path", paths: unclaimed.slice(0, 20) });
                }
              }

              await purgeExpiredChangesets(tx, project.id);
              const [task] = await tx.select().from(tasks).where(eq(tasks.id, run.taskId)).limit(1);
              const workTaskId = task ? await workItemOf(tx, task) : null;
              const [row] = await tx
                .insert(runChangesets)
                .values({
                  id: newId("changeset"),
                  organizationId: project.organizationId,
                  projectId: project.id,
                  runId: run.id,
                  taskId: run.taskId,
                  agentId: agent.id,
                  ownerUserId: agent.ownerUserId,
                  workTaskId,
                  kind: body.kind,
                  fileCount: prepared.files.length,
                  totalBytes: prepared.totalBytes,
                  baseCommit: body.base_commit ?? null,
                  withheld: body.withheld,
                })
                .returning();
              if (prepared.files.length > 0) {
                await tx.insert(runChangesetFiles).values(
                  prepared.files.map((f) => ({
                    changesetId: row!.id,
                    organizationId: project.organizationId,
                    path: f.path,
                    op: f.op,
                    baseSha256: f.base?.sha256 ?? null,
                    baseText: f.base?.gz ?? null,
                    afterSha256: f.after?.sha256 ?? null,
                    afterText: f.after?.gz ?? null,
                    size: f.size,
                    execSensitive: f.execSensitive,
                  })),
                );
              }
              // Paths and metadata only: file contents never enter the event log, outbox or activity.
              const fileList = prepared.files.map((f) => ({ path: f.path, op: f.op, exec_sensitive: f.execSensitive }));
              await queueEvent(tx, {
                organizationId: project.organizationId,
                projectId: project.id,
                type: "changeset.created",
                actor: agentActor(agent),
                correlationId: request.id,
                payload: {
                  changeset_id: row!.id,
                  run_id: run.id,
                  task_id: run.taskId,
                  work_task_id: workTaskId,
                  agent_id: agent.id,
                  owner_user_id: agent.ownerUserId,
                  kind: body.kind,
                  file_count: prepared.files.length,
                  withheld_count: body.withheld.length,
                  total_bytes: prepared.totalBytes,
                  files: fileList,
                  withheld: body.withheld,
                },
                activity: {
                  resourceType: "changeset",
                  resourceId: row!.id,
                  taskId: run.taskId,
                  summary: `${agent.name} shared its changes to ${prepared.files.length} file${prepared.files.length === 1 ? "" : "s"}`,
                },
              });
              const [ref] = await tx.select().from(tasks).where(eq(tasks.id, workTaskId ?? run.taskId)).limit(1);
              const refs = await agentRefs(tx, [agent.id]);
              return {
                status: 201,
                body: {
                  ...metaDto(row!, ref ?? null, refs.get(agent.id) ?? null),
                  files: prepared.files.map((f) => ({
                    path: f.path,
                    op: f.op,
                    base_sha256: f.base?.sha256 ?? null,
                    after_sha256: f.after?.sha256 ?? null,
                    size: f.size,
                    exec_sensitive: f.execSensitive,
                  })),
                },
              };
            },
          );
        });
        if (result.replayed) reply.header("idempotent-replayed", "true");
        return ok(request, reply, result.body, { status: result.status });
      },
    );

    // One changeset with its files (texts decompressed). Any project member may read it.
    r.get("/projects/:projectId/changesets/:changesetId", { ...guard, schema: { params: changesetParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "project.read");
        // Retention is evaluated here, in the tenant's own transaction (no cross-tenant sweeper).
        await purgeExpiredChangesets(tx, project.id);
        const [found] = await loadMeta(tx, and(eq(runChangesets.id, request.params.changesetId), eq(runChangesets.projectId, project.id))!, 1);
        if (!found) throw new ApiError("NOT_FOUND");
        if (found.dto.expired) return { gone: found.dto };
        const files = await tx.select().from(runChangesetFiles).where(eq(runChangesetFiles.changesetId, found.row.id)).orderBy(asc(runChangesetFiles.path));
        return {
          data: {
            ...found.dto,
            files: files.map((f) => ({
              path: f.path,
              op: f.op,
              base_sha256: f.baseSha256,
              after_sha256: f.afterSha256,
              base_text: unzip(f.baseText),
              after_text: unzip(f.afterText),
              size: f.size,
              exec_sensitive: f.execSensitive,
            })),
          },
        };
      });
      // Thrown after the commit, so the purge above is kept.
      if ("gone" in result) {
        throw new ApiError("GONE", "These changes are no longer kept: the work was done more than 30 days ago.", { reason: "expired", changeset: result.gone });
      }
      return ok(request, reply, result.data);
    });

    // Metadata of the project's changesets (no contents), newest first.
    r.get("/projects/:projectId/changesets", { ...guard, schema: { params: projectParams, querystring: listQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const q = request.query;
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "project.read");
        return listChangesetDtos(tx, project.id, q);
      });
      return ok(request, reply, data);
    });
  };
}
