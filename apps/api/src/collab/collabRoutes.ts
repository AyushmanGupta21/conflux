import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { collabDocuments, type Database } from "@conflux/db";
import { canInProject } from "@conflux/permissions";
import { requireProjectAccess, requireTenant, withTenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { normaliseDocPath, type CollabService } from "./collabService";

/**
 * `POST /projects/{id}/documents {path}` → `{document_id, created}` (plan §6, COLLAB-008).
 * Only the caller that gets `created: true` seeds the initial text, so two editors opening
 * the same file at once never insert it twice. Read-only members can open existing
 * documents but cannot create them.
 *
 * `create: false` only looks the document up (404 when nobody has shared the file yet). A
 * desktop uses it to show a team agent's file write live (docs/plans/multi-device-agents.md,
 * slice 5) without turning every file an agent touches into a shared document.
 */
export function collabRoutes(deps: { db: Database; collab: CollabService }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    r.post(
      "/projects/:projectId/documents",
      {
        preHandler: [api.authenticate, api.resolveTenant],
        schema: {
          params: z.object({ projectId: z.string().regex(/^proj_[0-9A-Z]{26}$/) }),
          body: z.object({ path: z.string().min(1).max(500), create: z.boolean().optional() }),
        },
      },
      async (request, reply) => {
        const tenant = requireTenant(request);
        const path = normaliseDocPath(request.body.path);
        const { project, role } = await withTenant(deps.db, tenant, (tx) => requireProjectAccess(tx, tenant, request.params.projectId, "project.read"));
        const canWrite = canInProject(role, "task.write");
        if (!canWrite || request.body.create === false) {
          const [existing] = await withTenant(deps.db, tenant, (tx) =>
            tx
              .select({ id: collabDocuments.id })
              .from(collabDocuments)
              .where(and(eq(collabDocuments.projectId, project.id), eq(collabDocuments.path, path)))
              .limit(1),
          );
          if (!existing) {
            if (request.body.create === false) throw new ApiError("NOT_FOUND", "Nobody shares this file yet.");
            throw new ApiError("FORBIDDEN", "Only developers can start a shared editing session.");
          }
          return ok(request, reply, { document_id: existing.id, created: false, path, can_edit: canWrite });
        }
        const result = await deps.collab.resolve(
          { orgIds: tenant.orgIds, userId: tenant.userId },
          { id: project.id, organizationId: project.organizationId },
          path,
        );
        return ok(request, reply, { document_id: result.documentId, created: result.created, path, can_edit: true }, { status: result.created ? 201 : 200 });
      },
    );
  };
}
