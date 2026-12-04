import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import { memberships, projectInvitations, projectMembers, projects, users, type Database } from "@conflux/db";
import { requireTenant, withTenant, type Tenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { appendEvent } from "../events/eventStore";

/**
 * The invitee's side of project invitations (collaboration.md): see your invitations, accept
 * one to join, or decline it. Nobody joins a project without accepting (owners and admins
 * invite through `POST /projects/{id}/members`, and can cancel a pending invitation).
 *
 * The invitee is not in the project's organization yet: tenant isolation lets them read (and
 * delete) only their own invitations. Accepting reads the invitation as the invitee first, and
 * only then widens the transaction's scope to exactly that organization, to add the membership
 * and record the event — the same writes an owner's direct add used to make, now on consent.
 */
const invitationParams = z.object({ invitationId: z.string().regex(/^inv_[0-9A-Z]{26}$/) });

type InvitationRow = typeof projectInvitations.$inferSelect;

function myInvitationDto(i: InvitationRow) {
  return {
    invitation_id: i.id,
    project_id: i.projectId,
    project_name: i.projectName,
    role: i.role,
    invited_by: { user_id: i.invitedBy, name: i.inviterName },
    created_at: i.createdAt.toISOString(),
    expires_at: i.expiresAt.toISOString(),
  };
}

/** The caller's own valid invitation (`null` when missing, expired or someone else's). */
async function ownInvitation(db: Database, tenant: Tenant, invitationId: string): Promise<InvitationRow | null> {
  const [row] = await withTenant(db, tenant, (tx) =>
    tx
      .select()
      .from(projectInvitations)
      .where(and(eq(projectInvitations.id, invitationId), eq(projectInvitations.inviteeUserId, tenant.userId), gt(projectInvitations.expiresAt, new Date())))
      .limit(1),
  );
  return row ?? null;
}

/** The caller, with exactly the invitation's organization added to the transaction scope. */
function scopedTo(tenant: Tenant, organizationId: string): Tenant {
  return { ...tenant, orgIds: [...new Set([...tenant.orgIds, organizationId])] };
}

const GONE = "This invitation is no longer valid: it was cancelled, it expired, or you already answered it.";

export function invitationRoutes(deps: { db: Database }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const guard = { preHandler: [api.authenticate, api.resolveTenant] };
    const { db } = deps;

    // Your pending invitations, newest first.
    r.get("/me/invitations", { ...guard }, async (request, reply) => {
      const tenant = requireTenant(request);
      const rows = await withTenant(db, tenant, (tx) =>
        tx
          .select()
          .from(projectInvitations)
          .where(and(eq(projectInvitations.inviteeUserId, tenant.userId), gt(projectInvitations.expiresAt, new Date())))
          .orderBy(desc(projectInvitations.createdAt))
          .limit(100),
      );
      return ok(request, reply, rows.map(myInvitationDto));
    });

    r.post("/me/invitations/:invitationId/accept", { ...guard, schema: { params: invitationParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const found = await ownInvitation(db, tenant, request.params.invitationId);
      if (!found) throw new ApiError("NOT_FOUND", GONE);
      const result = await withTenant(db, scopedTo(tenant, found.organizationId), async (tx) => {
        // Again under lock: it may have been cancelled or answered since.
        const [inv] = await tx
          .select()
          .from(projectInvitations)
          .where(and(eq(projectInvitations.id, found.id), eq(projectInvitations.inviteeUserId, tenant.userId), gt(projectInvitations.expiresAt, new Date())))
          .for("update")
          .limit(1);
        if (!inv) throw new ApiError("NOT_FOUND", GONE);
        const [project] = await tx.select().from(projects).where(eq(projects.id, inv.projectId)).for("update").limit(1);
        if (!project || project.status === "archived") {
          await tx.delete(projectInvitations).where(eq(projectInvitations.id, inv.id));
          throw new ApiError("CONFLICT", "That project was archived.");
        }
        await tx.insert(memberships).values({ organizationId: inv.organizationId, userId: tenant.userId, role: "member" }).onConflictDoNothing();
        const [existing] = await tx
          .select()
          .from(projectMembers)
          .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, tenant.userId)))
          .limit(1);
        await tx.delete(projectInvitations).where(eq(projectInvitations.id, inv.id));
        if (existing?.status === "active") return { projectId: project.id, role: existing.role, sequence: project.eventSequence };
        const now = new Date();
        if (existing) {
          await tx
            .update(projectMembers)
            .set({ role: inv.role, status: "active", version: sql`${projectMembers.version} + 1`, updatedAt: now })
            .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, tenant.userId)));
        } else {
          await tx.insert(projectMembers).values({ projectId: project.id, userId: tenant.userId, organizationId: inv.organizationId, role: inv.role, createdAt: now, updatedAt: now });
        }
        const [me] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, tenant.userId)).limit(1);
        const evt = await appendEvent(tx, {
          organizationId: inv.organizationId,
          projectId: project.id,
          type: "member.added",
          actor: { type: "human", id: tenant.userId },
          correlationId: request.id,
          payload: { user_id: tenant.userId, role: inv.role, invited_by: inv.invitedBy },
          activity: { resourceType: "member", resourceId: tenant.userId, summary: `${me?.name ?? "A teammate"} accepted the invitation and joined as ${inv.role}` },
        });
        return { projectId: project.id, role: inv.role, sequence: evt.sequence };
      });
      return ok(request, reply, { project_id: result.projectId, role: result.role, joined: true }, { meta: { event_sequence: result.sequence } });
    });

    r.post("/me/invitations/:invitationId/decline", { ...guard, schema: { params: invitationParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const found = await ownInvitation(db, tenant, request.params.invitationId);
      if (!found) throw new ApiError("NOT_FOUND", GONE);
      await withTenant(db, scopedTo(tenant, found.organizationId), async (tx) => {
        const [gone] = await tx
          .delete(projectInvitations)
          .where(and(eq(projectInvitations.id, found.id), eq(projectInvitations.inviteeUserId, tenant.userId)))
          .returning();
        if (!gone) throw new ApiError("NOT_FOUND", GONE);
        const [me] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, tenant.userId)).limit(1);
        await appendEvent(tx, {
          organizationId: gone.organizationId,
          projectId: gone.projectId,
          type: "member.invitation_declined",
          actor: { type: "human", id: tenant.userId },
          correlationId: request.id,
          payload: { user_id: tenant.userId },
          activity: { resourceType: "member", resourceId: tenant.userId, summary: `${me?.name ?? "A teammate"} declined the invitation` },
        });
      });
      return ok(request, reply, { declined: true });
    });
  };
}
