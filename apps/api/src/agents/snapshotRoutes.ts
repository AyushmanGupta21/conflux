import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { newId, projectSnapshotBlobs, projectSnapshotFiles, projectSnapshots, users, type Database, type Tx } from "@conflux/db";
import { requireProjectAccess, requireTenant, withTenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { queueEvent } from "../events/eventStore";
import { readIdempotencyKey, requestHash, withIdempotency } from "../idempotency";
import { humanActor, projectParams, relativePath } from "./agentRoutes";
import { MAX_CHANGESET_BODY_BYTES, MAX_CHANGESET_TEXT_BYTES, WITHHELD_REASONS, changesetPathProblem, isExecSensitive, isSensitiveFileName, secretKind } from "./changesets";

/**
 * Project snapshots: "Get project files from a teammate" (docs/plans/multi-device-agents.md,
 * "Project snapshots"; collaboration.md; security.md #201, #235).
 *
 * A member shares their folder so a teammate's device can copy it exactly (byte-equal,
 * verified by sha256) without git or an archive. Contents are stored once per project,
 * addressed by sha256, so publishing again only uploads what changed:
 *
 * 1. `POST /snapshot-blobs/missing` — which of these contents the server does not have yet;
 * 2. `POST /snapshot-blobs` — upload them in chunks (each request under the changeset body
 *    limit); the server hashes them itself, refuses binary, oversized and credential content;
 * 3. `POST /snapshots` — publish the manifest (paths, sha256, withheld list). The author is
 *    always the caller; paths are re-validated; `exec_sensitive` is computed here; sensitive
 *    file names are refused.
 *
 * Readers are project members (`GET /snapshots`, `GET /snapshots/{id}`,
 * `POST /snapshots/{id}/contents`); publishers need `task.write` (developers and up, as for
 * changesets). Each member keeps their latest {@link SNAPSHOTS_KEPT_PER_MEMBER} snapshots per
 * project; contents no snapshot references are dropped. Contents never enter events,
 * activity, logs or idempotency records.
 */
export const MAX_SNAPSHOT_FILES = 3000;
export const MAX_SNAPSHOT_TOTAL_BYTES = 50 * 1024 * 1024;
export const MAX_SNAPSHOT_WITHHELD = 2000;
/** A file's text, as for changesets. Larger files are withheld (`too_large`). */
export const MAX_SNAPSHOT_FILE_BYTES = MAX_CHANGESET_TEXT_BYTES;
/** Each upload / publish request stays under this (the changeset body limit). */
export const MAX_SNAPSHOT_BODY_BYTES = MAX_CHANGESET_BODY_BYTES;
/** Most contents fetched per `contents` request; the rest are listed in `remaining`. */
export const MAX_SNAPSHOT_FETCH_BYTES = 4 * 1024 * 1024;
export const MAX_SNAPSHOT_FETCH_HASHES = 500;
export const SNAPSHOTS_KEPT_PER_MEMBER = 3;
/** Contents nobody references yet are kept this long (a publish in progress uploads them first). */
export const SNAPSHOT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;

const snapshotId = z.string().regex(/^snp_[0-9A-Z]{26}$/);
const userId = z.string().regex(/^usr_[0-9A-Z]{26}$/);
const snapshotParams = projectParams.extend({ snapshotId });
const sha256 = z
  .string()
  .regex(/^[0-9a-fA-F]{64}$/)
  .transform((s) => s.toLowerCase());
const snapshotPath = relativePath.superRefine((path, ctx) => {
  const problem = changesetPathProblem(path);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
});

const missingBody = z.object({ sha256: z.array(sha256).max(MAX_SNAPSHOT_FILES) }).strict();
const blobsBody = z
  .object({
    blobs: z
      .array(z.object({ text: z.string().max(MAX_SNAPSHOT_FILE_BYTES), sha256: sha256.optional() }).strict())
      .min(1)
      .max(MAX_SNAPSHOT_FILES),
  })
  .strict();
const publishBody = z
  .object({
    files: z.array(z.object({ path: snapshotPath, sha256 }).strict()).max(MAX_SNAPSHOT_FILES),
    withheld: z
      .array(z.object({ path: snapshotPath, reason: z.enum(WITHHELD_REASONS) }).strict())
      .max(MAX_SNAPSHOT_WITHHELD)
      .default([]),
  })
  .strict();
const listQuery = z.object({
  author_user_id: userId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const contentsBody = z.object({ sha256: z.array(sha256).min(1).max(MAX_SNAPSHOT_FETCH_HASHES) }).strict();

type SnapshotRow = typeof projectSnapshots.$inferSelect;

const invalid = (message: string, details: Record<string, unknown>) => new ApiError("VALIDATION_ERROR", message, details);

function metaDto(s: SnapshotRow, authorName: string | null) {
  return {
    snapshot_id: s.id,
    author: { user_id: s.authorUserId, name: authorName },
    file_count: s.fileCount,
    total_bytes: s.totalBytes,
    withheld_count: s.withheld.length,
    withheld: s.withheld,
    created_at: s.createdAt.toISOString(),
  };
}

async function loadSnapshots(tx: Tx, projectId: string, q: { author_user_id?: string | undefined; snapshot_id?: string; latestPerAuthor: boolean; limit: number }) {
  const filters = [eq(projectSnapshots.projectId, projectId)];
  if (q.author_user_id) filters.push(eq(projectSnapshots.authorUserId, q.author_user_id));
  if (q.snapshot_id) filters.push(eq(projectSnapshots.id, q.snapshot_id));
  if (q.latestPerAuthor) {
    filters.push(
      sql`${projectSnapshots.id} = (SELECT s2.id FROM project_snapshots s2 WHERE s2.project_id = ${projectSnapshots.projectId} AND s2.author_user_id = ${projectSnapshots.authorUserId} ORDER BY s2.created_at DESC, s2.id DESC LIMIT 1)`,
    );
  }
  const rows = await tx
    .select({ s: projectSnapshots, name: users.displayName })
    .from(projectSnapshots)
    .leftJoin(users, eq(users.id, projectSnapshots.authorUserId))
    .where(and(...filters))
    .orderBy(desc(projectSnapshots.createdAt), desc(projectSnapshots.id))
    .limit(q.limit);
  return rows.map((r) => ({ row: r.s, dto: metaDto(r.s, r.name) }));
}

/** Keeps the author's latest snapshots and drops contents nothing references any more. */
async function applyRetention(tx: Tx, projectId: string, authorUserId: string): Promise<void> {
  await tx.execute(sql`
    DELETE FROM project_snapshots WHERE id IN (
      SELECT id FROM project_snapshots WHERE project_id = ${projectId} AND author_user_id = ${authorUserId}
      ORDER BY created_at DESC, id DESC OFFSET ${SNAPSHOTS_KEPT_PER_MEMBER})`);
  await tx.execute(sql`
    DELETE FROM project_snapshot_blobs b
    WHERE b.project_id = ${projectId}
      AND b.created_at < now() - make_interval(secs => ${SNAPSHOT_ORPHAN_GRACE_MS / 1000})
      AND NOT EXISTS (SELECT 1 FROM project_snapshot_files f WHERE f.project_id = b.project_id AND f.sha256 = b.sha256)`);
}

export function snapshotRoutes(deps: { db: Database }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const guard = { preHandler: [api.authenticate, api.resolveTenant] };
    const { db } = deps;

    // Which of these contents the server does not have yet (so publishing again only uploads what changed).
    r.post(
      "/projects/:projectId/snapshot-blobs/missing",
      { ...guard, bodyLimit: MAX_SNAPSHOT_BODY_BYTES, schema: { params: projectParams, body: missingBody } },
      async (request, reply) => {
        const tenant = requireTenant(request);
        const wanted = [...new Set(request.body.sha256)];
        const data = await withTenant(db, tenant, async (tx) => {
          const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
          if (wanted.length === 0) return { missing: [] as string[] };
          const have = await tx
            .select({ sha: projectSnapshotBlobs.sha256 })
            .from(projectSnapshotBlobs)
            .where(and(eq(projectSnapshotBlobs.projectId, project.id), inArray(projectSnapshotBlobs.sha256, wanted)));
          const known = new Set(have.map((h) => h.sha));
          return { missing: wanted.filter((s) => !known.has(s)) };
        });
        return ok(request, reply, data);
      },
    );

    // Upload contents (a chunk at a time). The server hashes them itself.
    r.post(
      "/projects/:projectId/snapshot-blobs",
      { ...guard, bodyLimit: MAX_SNAPSHOT_BODY_BYTES, schema: { params: projectParams, body: blobsBody } },
      async (request, reply) => {
        const tenant = requireTenant(request);
        const prepared = request.body.blobs.map((b, i) => {
          const field = `blobs.${i}`;
          if (b.text.includes("\u0000")) throw invalid("Binary files are not shared; withhold them.", { reason: "binary", field });
          const raw = Buffer.from(b.text, "utf8");
          if (raw.length > MAX_SNAPSHOT_FILE_BYTES) {
            throw invalid(`A file can be at most ${MAX_SNAPSHOT_FILE_BYTES} bytes; withhold larger files.`, { reason: "too_large", field, limit: MAX_SNAPSHOT_FILE_BYTES });
          }
          // The kind of credential only: the match itself is never echoed or logged.
          const kind = secretKind(b.text);
          if (kind) throw invalid("The file contains a credential; withhold it.", { reason: "secret_content", field, kind });
          const digest = createHash("sha256").update(raw).digest("hex");
          if (b.sha256 !== undefined && b.sha256 !== digest) throw invalid("The file does not match its sha256.", { reason: "sha_mismatch", field });
          return { sha256: digest, size: raw.length, gz: gzipSync(raw) };
        });
        const data = await withTenant(db, tenant, async (tx) => {
          const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
          if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
          const unique = [...new Map(prepared.map((p) => [p.sha256, p])).values()];
          await tx
            .insert(projectSnapshotBlobs)
            .values(unique.map((p) => ({ organizationId: project.organizationId, projectId: project.id, sha256: p.sha256, size: p.size, content: p.gz })))
            // Re-uploading known contents refreshes their age, so the orphan sweep keeps them for a publish in progress.
            .onConflictDoUpdate({ target: [projectSnapshotBlobs.projectId, projectSnapshotBlobs.sha256], set: { createdAt: sql`now()` } });
          return { stored: prepared.map((p) => ({ sha256: p.sha256, size: p.size })) };
        });
        return ok(request, reply, data, { status: 201 });
      },
    );

    // Publish a snapshot of the caller's folder: the manifest (contents uploaded first).
    r.post(
      "/projects/:projectId/snapshots",
      { ...guard, bodyLimit: MAX_SNAPSHOT_BODY_BYTES, schema: { params: projectParams, body: publishBody } },
      async (request, reply) => {
        const tenant = requireTenant(request);
        const key = readIdempotencyKey(request, false);
        const body = request.body;
        const seen = new Set<string>();
        for (const [i, path] of [...body.files.map((f) => f.path), ...body.withheld.map((w) => w.path)].entries()) {
          const lower = path.toLowerCase();
          if (seen.has(lower)) throw invalid("Each file can be listed only once.", { reason: "duplicate_path", path, index: i });
          seen.add(lower);
        }
        for (const [i, f] of body.files.entries()) {
          if (isSensitiveFileName(f.path)) throw invalid("Sensitive files are never shared; withhold them.", { reason: "sensitive_path", field: `files.${i}`, path: f.path });
        }
        const result = await withTenant(db, tenant, async (tx) => {
          const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "task.write");
          if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
          return withIdempotency(
            tx,
            { actorId: tenant.userId, key, organizationId: project.organizationId, hash: requestHash("POST", request.url, body) },
            async () => {
              const shas = [...new Set(body.files.map((f) => f.sha256))];
              const sizes = new Map<string, number>();
              for (let i = 0; i < shas.length; i += 500) {
                const rows = await tx
                  .select({ sha: projectSnapshotBlobs.sha256, size: projectSnapshotBlobs.size })
                  .from(projectSnapshotBlobs)
                  .where(and(eq(projectSnapshotBlobs.projectId, project.id), inArray(projectSnapshotBlobs.sha256, shas.slice(i, i + 500))))
                  .for("update");
                for (const row of rows) sizes.set(row.sha, row.size);
              }
              const missing = shas.filter((s) => !sizes.has(s));
              if (missing.length > 0) {
                throw new ApiError("CONFLICT", "Upload the files' contents before publishing.", { reason: "missing_content", sha256: missing.slice(0, 50), missing_count: missing.length });
              }
              const files = body.files.map((f) => ({ path: f.path, sha256: f.sha256, size: sizes.get(f.sha256)!, execSensitive: isExecSensitive(f.path) }));
              const totalBytes = files.reduce((n, f) => n + f.size, 0);
              if (totalBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
                throw invalid(`A snapshot can carry at most ${MAX_SNAPSHOT_TOTAL_BYTES} bytes of text.`, { reason: "too_large", limit: MAX_SNAPSHOT_TOTAL_BYTES, total_bytes: totalBytes });
              }
              const [row] = await tx
                .insert(projectSnapshots)
                .values({
                  id: newId("snapshot"),
                  organizationId: project.organizationId,
                  projectId: project.id,
                  // Always the caller: a member publishes only their own folder.
                  authorUserId: tenant.userId,
                  fileCount: files.length,
                  totalBytes,
                  withheld: body.withheld,
                })
                .returning();
              for (let i = 0; i < files.length; i += 500) {
                await tx.insert(projectSnapshotFiles).values(
                  files.slice(i, i + 500).map((f) => ({
                    snapshotId: row!.id,
                    organizationId: project.organizationId,
                    projectId: project.id,
                    path: f.path,
                    sha256: f.sha256,
                    size: f.size,
                    execSensitive: f.execSensitive,
                  })),
                );
              }
              await applyRetention(tx, project.id, tenant.userId);
              const [author] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, tenant.userId)).limit(1);
              const dto = metaDto(row!, author?.name ?? null);
              // Counts and metadata only: no paths of contents, and never contents, in the event log.
              await queueEvent(tx, {
                organizationId: project.organizationId,
                projectId: project.id,
                type: "snapshot.published",
                actor: humanActor(tenant),
                correlationId: request.id,
                payload: {
                  snapshot_id: row!.id,
                  author_user_id: tenant.userId,
                  file_count: files.length,
                  withheld_count: body.withheld.length,
                  total_bytes: totalBytes,
                },
                activity: {
                  resourceType: "snapshot",
                  resourceId: row!.id,
                  summary: `${author?.name ?? "A teammate"} shared the project files (${files.length} file${files.length === 1 ? "" : "s"})`,
                },
              });
              return {
                status: 201,
                body: { ...dto, files: files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, exec_sensitive: f.execSensitive })) },
              };
            },
          );
        });
        if (result.replayed) reply.header("idempotent-replayed", "true");
        return ok(request, reply, result.body, { status: result.status });
      },
    );

    // Snapshots (metadata only): each member's latest, or every kept one of `author_user_id`.
    r.get("/projects/:projectId/snapshots", { ...guard, schema: { params: projectParams, querystring: listQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const q = request.query;
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "project.read");
        return (await loadSnapshots(tx, project.id, { author_user_id: q.author_user_id, latestPerAuthor: !q.author_user_id, limit: q.limit })).map((s) => s.dto);
      });
      return ok(request, reply, data);
    });

    // One snapshot with its manifest (no contents).
    r.get("/projects/:projectId/snapshots/:snapshotId", { ...guard, schema: { params: snapshotParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "project.read");
        const [found] = await loadSnapshots(tx, project.id, { snapshot_id: request.params.snapshotId, latestPerAuthor: false, limit: 1 });
        if (!found) throw new ApiError("NOT_FOUND");
        const files = await tx
          .select()
          .from(projectSnapshotFiles)
          .where(eq(projectSnapshotFiles.snapshotId, found.row.id))
          .orderBy(asc(projectSnapshotFiles.path));
        return { ...found.dto, files: files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size, exec_sensitive: f.execSensitive })) };
      });
      return ok(request, reply, data);
    });

    // Contents of files in a snapshot, by sha256, up to MAX_SNAPSHOT_FETCH_BYTES per request.
    r.post(
      "/projects/:projectId/snapshots/:snapshotId/contents",
      { ...guard, schema: { params: snapshotParams, body: contentsBody } },
      async (request, reply) => {
        const tenant = requireTenant(request);
        const wanted = [...new Set(request.body.sha256)];
        const data = await withTenant(db, tenant, async (tx) => {
          const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "project.read");
          const [snap] = await tx
            .select({ id: projectSnapshots.id })
            .from(projectSnapshots)
            .where(and(eq(projectSnapshots.id, request.params.snapshotId), eq(projectSnapshots.projectId, project.id)))
            .limit(1);
          if (!snap) throw new ApiError("NOT_FOUND");
          // Only contents this snapshot references: a reader cannot probe the store by hash.
          const inSnapshot = await tx
            .selectDistinct({ sha: projectSnapshotFiles.sha256 })
            .from(projectSnapshotFiles)
            .where(and(eq(projectSnapshotFiles.snapshotId, snap.id), inArray(projectSnapshotFiles.sha256, wanted)));
          const allowed = new Set(inSnapshot.map((s) => s.sha));
          const foreign = wanted.filter((s) => !allowed.has(s));
          if (foreign.length > 0) throw invalid("These contents are not part of the snapshot.", { reason: "not_in_snapshot", sha256: foreign.slice(0, 20) });
          const sizes = await tx
            .select({ sha: projectSnapshotBlobs.sha256, size: projectSnapshotBlobs.size })
            .from(projectSnapshotBlobs)
            .where(and(eq(projectSnapshotBlobs.projectId, project.id), inArray(projectSnapshotBlobs.sha256, wanted)));
          const sizeOf = new Map(sizes.map((s) => [s.sha, s.size]));
          const take: string[] = [];
          let bytes = 0;
          for (const sha of wanted) {
            const size = sizeOf.get(sha) ?? 0;
            if (take.length > 0 && bytes + size > MAX_SNAPSHOT_FETCH_BYTES) break;
            take.push(sha);
            bytes += size;
          }
          const rows = await tx
            .select({ sha: projectSnapshotBlobs.sha256, content: projectSnapshotBlobs.content })
            .from(projectSnapshotBlobs)
            .where(and(eq(projectSnapshotBlobs.projectId, project.id), inArray(projectSnapshotBlobs.sha256, take)));
          return {
            contents: rows.map((row) => ({
              sha256: row.sha,
              text: gunzipSync(Buffer.from(row.content), { maxOutputLength: MAX_SNAPSHOT_FILE_BYTES }).toString("utf8"),
            })),
            remaining: wanted.slice(take.length),
          };
        });
        return ok(request, reply, data);
      },
    );
  };
}
