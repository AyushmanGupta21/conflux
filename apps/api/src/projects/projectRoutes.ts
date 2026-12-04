import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, asc, count, desc, eq, gt, inArray, like, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import { newId, projectEvents, projectInvitations, projectMembers, projects, tasks, users, type Database, type Tx } from "@conflux/db";
import { canGrant, canInOrg, isRole, ROLES, type Role } from "@conflux/permissions";
import { requireProjectAccess, requireOrgPermission, requireTenant, withTenant, type Tenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { appendEvent, queueEvent, toEventDto, type Actor } from "../events/eventStore";
import { readIdempotencyKey, requestHash, withIdempotency } from "../idempotency";
import { decodeCursor, pageQuerySchema, toPage } from "../pagination";

/**
 * Project API (TASK-API-PROJECT-001..005, api.md #11-#14, #27-#28).
 * Every mutation appends a durable event in the same transaction (eventStore).
 */
export const REPLAY_MAX_EVENTS = 5000;

const roleSchema = z.enum(ROLES);
const projectIdParams = z.object({ projectId: z.string().regex(/^proj_[0-9A-Z]{26}$/) });
const memberParams = projectIdParams.extend({ userId: z.string().regex(/^usr_[0-9A-Z]{26}$/) });

const createBody = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).optional(),
  organization_id: z.string().regex(/^org_[0-9A-Z]{26}$/).optional(),
  default_branch: z.string().trim().min(1).max(200).optional(),
});

const updateBody = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    default_branch: z.string().trim().min(1).max(200).nullable().optional(),
    status: z.enum(["active", "archived"]).optional(),
    /** Share agents' changes between devices (slice 7). Owners and admins only. */
    share_agent_changes: z.boolean().optional(),
  })
  .refine((b) => Object.keys(b).length > 0, { message: "nothing to update" });

const listQuery = pageQuerySchema.extend({ status: z.enum(["active", "archived", "all"]).default("active") });
const addMemberBody = z.union([
  z.object({ user_id: z.string().regex(/^usr_[0-9A-Z]{26}$/), role: roleSchema }),
  z.object({ email: z.string().email().max(320), role: roleSchema }),
]);
const updateMemberBody = z.object({ role: roleSchema });
const eventsQuery = z.object({
  after_sequence: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(1000).default(500),
});
const bootstrapQuery = z.object({ after: z.coerce.number().int().min(0).default(0) });

type ProjectRow = typeof projects.$inferSelect;

export function projectDto(p: ProjectRow, role?: Role) {
  return {
    project_id: p.id,
    organization_id: p.organizationId,
    name: p.name,
    slug: p.slug,
    description: p.description,
    status: p.status,
    default_branch: p.defaultBranch,
    share_agent_changes: p.shareAgentChanges,
    version: p.version,
    sync_sequence: p.eventSequence,
    created_by: p.createdBy,
    created_at: p.createdAt.toISOString(),
    updated_at: p.updatedAt.toISOString(),
    archived_at: p.archivedAt?.toISOString() ?? null,
    ...(role ? { your_role: role } : {}),
  };
}

function actorOf(tenant: Tenant): Actor {
  return { type: "human", id: tenant.userId };
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "project"
  );
}

async function uniqueSlug(tx: Tx, organizationId: string, name: string): Promise<string> {
  const base = slugify(name);
  const taken = new Set(
    (
      await tx
        .select({ slug: projects.slug })
        .from(projects)
        .where(and(eq(projects.organizationId, organizationId), like(projects.slug, `${base}%`)))
    ).map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${newId("project").slice(-6).toLowerCase()}`;
}

/** `If-Match: "3"` or `W/"3"` → 3. */
function readIfMatch(request: FastifyRequest): number | null {
  const header = request.headers["if-match"];
  if (!header) return null;
  const match = /^(?:W\/)?"?(\d+)"?$/.exec(String(header).trim());
  if (!match?.[1]) throw new ApiError("VALIDATION_ERROR", "The If-Match header is invalid.", { header: "If-Match" });
  return Number(match[1]);
}

async function memberRows(tx: Tx, projectId: string) {
  return tx
    .select({
      userId: projectMembers.userId,
      role: projectMembers.role,
      status: projectMembers.status,
      version: projectMembers.version,
      createdAt: projectMembers.createdAt,
      email: users.email,
      displayName: users.displayName,
      avatarUrl: users.avatarUrl,
    })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(eq(projectMembers.projectId, projectId))
    .orderBy(asc(projectMembers.createdAt));
}

function memberDto(m: Awaited<ReturnType<typeof memberRows>>[number]) {
  return {
    user_id: m.userId,
    email: m.email,
    display_name: m.displayName,
    avatar_url: m.avatarUrl,
    role: m.role,
    status: m.status,
    version: m.version,
    joined_at: m.createdAt.toISOString(),
  };
}

/** How long an invitation stays valid; inviting again renews it. */
export const INVITATION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** The project's pending (unexpired) invitations, with the invitee's profile. */
async function invitationRows(tx: Tx, projectId: string) {
  return tx
    .select({ inv: projectInvitations, email: users.email, displayName: users.displayName, avatarUrl: users.avatarUrl })
    .from(projectInvitations)
    .innerJoin(users, eq(users.id, projectInvitations.inviteeUserId))
    .where(and(eq(projectInvitations.projectId, projectId), gt(projectInvitations.expiresAt, new Date())))
    .orderBy(asc(projectInvitations.createdAt));
}

/** A pending invitation in the members list: `status: "invited"`, no access until accepted. */
function invitedDto(r: Awaited<ReturnType<typeof invitationRows>>[number]) {
  return {
    user_id: r.inv.inviteeUserId,
    email: r.email,
    display_name: r.displayName,
    avatar_url: r.avatarUrl,
    role: r.inv.role,
    status: "invited" as const,
    version: 0,
    joined_at: r.inv.createdAt.toISOString(),
    invitation_id: r.inv.id,
    invited_by: r.inv.invitedBy,
    expires_at: r.inv.expiresAt.toISOString(),
  };
}

async function activeOwnerCount(tx: Tx, projectId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.role, "owner"), eq(projectMembers.status, "active")));
  return Number(row?.n ?? 0);
}

export async function taskSummary(tx: Tx, projectId: string) {
  const rows = await tx
    .select({ status: tasks.status, n: count() })
    .from(tasks)
    .where(eq(tasks.projectId, projectId))
    .groupBy(tasks.status);
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
  return { total: rows.reduce((sum, r) => sum + Number(r.n), 0), by_status: byStatus };
}

/**
 * Where a new project goes when the caller does not say: the one organization they may create
 * projects in. Joining a teammate's project makes you a member of their organization (which
 * cannot create projects there), so it never makes your own workspace ambiguous. With several
 * that allow it, the one you own; otherwise the caller must choose.
 */
export function defaultOrganization(tenant: Pick<Tenant, "orgIds" | "orgRoles">): string | undefined {
  if (tenant.orgIds.length <= 1) return tenant.orgIds[0];
  const allowed = tenant.orgIds.filter((id) => {
    const role = tenant.orgRoles.get(id);
    return role !== undefined && canInOrg(role, "project.create");
  });
  if (allowed.length === 1) return allowed[0];
  const owned = allowed.filter((id) => tenant.orgRoles.get(id) === "owner");
  if (owned.length === 1) return owned[0];
  throw new ApiError("VALIDATION_ERROR", "Choose the organization for this project.", { field: "organization_id" });
}

export function projectRoutes(deps: { db: Database }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const guard = { preHandler: [api.authenticate, api.resolveTenant] };
    const { db } = deps;

    // PROJECT-001 — create
    r.post("/projects", { ...guard, schema: { body: createBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const key = readIdempotencyKey(request, true);
      const body = request.body;
      const organizationId = body.organization_id ?? defaultOrganization(tenant);
      if (!organizationId) throw new ApiError("FORBIDDEN", "You are not a member of any organization.");
      requireOrgPermission(tenant, organizationId, "project.create");

      const result = await withTenant(db, tenant, (tx) =>
        withIdempotency(tx, { actorId: tenant.userId, key, organizationId, hash: requestHash("POST", "/projects", body) }, async () => {
          const projectId = newId("project");
          const now = new Date();
          const [project] = await tx
            .insert(projects)
            .values({
              id: projectId,
              organizationId,
              name: body.name,
              slug: await uniqueSlug(tx, organizationId, body.name),
              description: body.description ?? null,
              defaultBranch: body.default_branch ?? null,
              createdBy: tenant.userId,
              createdAt: now,
              updatedAt: now,
            })
            .returning();
          await tx.insert(projectMembers).values({ projectId, userId: tenant.userId, organizationId, role: "owner", createdAt: now, updatedAt: now });
          await queueEvent(tx, {
            organizationId,
            projectId,
            type: "project.created",
            actor: actorOf(tenant),
            correlationId: request.id,
            payload: { project_id: projectId, version: 1, project: projectDto(project!) },
            activity: { resourceType: "project", resourceId: projectId, summary: `Created project ${body.name}` },
          });
          const added = await appendEvent(tx, {
            organizationId,
            projectId,
            type: "member.added",
            actor: actorOf(tenant),
            correlationId: request.id,
            payload: { user_id: tenant.userId, role: "owner" },
            activity: { resourceType: "member", resourceId: tenant.userId, summary: "Joined as owner" },
          });
          const fresh = { ...project!, eventSequence: added.sequence };
          return { status: 201, body: { data: projectDto(fresh, "owner"), meta: { event_sequence: added.sequence } } };
        }),
      );
      reply.header("etag", `"${(result.body.data as { version: number }).version}"`);
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return ok(request, reply, result.body.data, { status: result.status, meta: result.body.meta });
    });

    // PROJECT-004 — list authorized projects (cursor pagination)
    r.get("/projects", { ...guard, schema: { querystring: listQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const q = request.query;
      const adminOrgs = [...tenant.orgRoles.entries()].filter(([, role]) => role === "admin" || role === "owner").map(([id]) => id);
      const rows = await withTenant(db, tenant, async (tx) => {
        const memberOf = tx
          .select({ id: projectMembers.projectId })
          .from(projectMembers)
          .where(and(eq(projectMembers.userId, tenant.userId), eq(projectMembers.status, "active")));
        const visible = adminOrgs.length > 0 ? or(inArray(projects.id, memberOf), inArray(projects.organizationId, adminOrgs)) : inArray(projects.id, memberOf);
        const filters = [visible];
        if (q.status !== "all") filters.push(eq(projects.status, q.status));
        if (q.cursor) {
          const c = decodeCursor(q.cursor);
          filters.push(or(lt(projects.createdAt, c.createdAt), and(eq(projects.createdAt, c.createdAt), lt(projects.id, c.id))));
        }
        return tx
          .select()
          .from(projects)
          .where(and(...filters))
          .orderBy(desc(projects.createdAt), desc(projects.id))
          .limit(q.limit + 1);
      });
      const page = toPage(rows, q.limit);
      return ok(request, reply, page.items.map((p) => projectDto(p)), { nextCursor: page.nextCursor });
    });

    // PROJECT-002 — get
    r.get("/projects/:projectId", { ...guard, schema: { params: projectIdParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const data = await withTenant(db, tenant, async (tx) => {
        const { project, role } = await requireProjectAccess(tx, tenant, request.params.projectId, "project.read");
        const [members] = await tx
          .select({ n: count() })
          .from(projectMembers)
          .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.status, "active")));
        return {
          ...projectDto(project, role),
          member_count: Number(members?.n ?? 0),
          task_summary: await taskSummary(tx, project.id),
          active_agent_count: 0,
          repository_links: project.defaultBranch ? [{ default_branch: project.defaultBranch }] : [],
        };
      });
      reply.header("etag", `"${data.version}"`);
      return ok(request, reply, data);
    });

    // PROJECT-003 — update / archive (optimistic concurrency via If-Match)
    r.patch("/projects/:projectId", { ...guard, schema: { params: projectIdParams, body: updateBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const expected = readIfMatch(request);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const archiving = body.status !== undefined;
        // Project-wide policies (sharing agents' changes) are for owners and admins.
        const permission = archiving ? "project.archive" : body.share_agent_changes !== undefined ? "project.settings" : "project.write";
        const { project, role } = await requireProjectAccess(tx, tenant, request.params.projectId, permission, {
          forUpdate: true,
        });
        if (expected !== null && expected !== project.version) {
          throw new ApiError("RESOURCE_VERSION_CONFLICT", undefined, { expected_version: expected, current_version: project.version });
        }
        const changes: Partial<ProjectRow> = {};
        if (body.name !== undefined && body.name !== project.name) changes.name = body.name;
        if (body.description !== undefined && body.description !== project.description) changes.description = body.description;
        if (body.default_branch !== undefined && body.default_branch !== project.defaultBranch) changes.defaultBranch = body.default_branch;
        if (body.share_agent_changes !== undefined && body.share_agent_changes !== project.shareAgentChanges) changes.shareAgentChanges = body.share_agent_changes;
        if (body.status !== undefined && body.status !== project.status) {
          changes.status = body.status;
          changes.archivedAt = body.status === "archived" ? new Date() : null;
        }
        if (Object.keys(changes).length === 0) return { project, role, sequence: project.eventSequence };

        const [updated] = await tx
          .update(projects)
          .set({ ...changes, version: sql`${projects.version} + 1`, updatedAt: new Date() })
          .where(eq(projects.id, project.id))
          .returning();
        const type = changes.status === "archived" ? "project.archived" : changes.status === "active" ? "project.restored" : "project.updated";
        const evt = await appendEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type,
          actor: actorOf(tenant),
          correlationId: request.id,
          payload: {
            project_id: project.id,
            version: updated!.version,
            project: projectDto(updated!),
            changes: Object.fromEntries(
              Object.entries({
                name: changes.name,
                description: changes.description,
                default_branch: changes.defaultBranch,
                share_agent_changes: changes.shareAgentChanges,
                status: changes.status,
              }).filter(
                ([, v]) => v !== undefined,
              ),
            ),
          },
          activity: {
            resourceType: "project",
            resourceId: project.id,
            summary:
              type === "project.archived"
                ? "Archived the project"
                : type === "project.restored"
                  ? "Restored the project"
                  : changes.shareAgentChanges !== undefined && Object.keys(changes).length === 1
                    ? changes.shareAgentChanges
                      ? "Turned on sharing agents' changes between devices"
                      : "Turned off sharing agents' changes between devices"
                    : "Updated project details",
          },
        });
        return { project: { ...updated!, eventSequence: evt.sequence }, role, sequence: evt.sequence };
      });
      reply.header("etag", `"${result.project.version}"`);
      return ok(request, reply, projectDto(result.project, result.role), { meta: { event_sequence: result.sequence } });
    });

    // PROJECT-005 — membership
    r.get("/projects/:projectId/members", { ...guard, schema: { params: projectIdParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const { rows, invites } = await withTenant(db, tenant, async (tx) => {
        await requireProjectAccess(tx, tenant, request.params.projectId, "members.read");
        return { rows: await memberRows(tx, request.params.projectId), invites: await invitationRows(tx, request.params.projectId) };
      });
      // Pending invitations follow the members, as `status: "invited"` (no access until accepted).
      return ok(request, reply, [...rows.map(memberDto), ...invites.map(invitedDto)]);
    });

    r.post("/projects/:projectId/members", { ...guard, schema: { params: projectIdParams, body: addMemberBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project, role: actorRole } = await requireProjectAccess(tx, tenant, request.params.projectId, "members.manage", { forUpdate: true });
        if (!canGrant(actorRole, body.role)) throw new ApiError("FORBIDDEN", "You cannot grant a role above your own.");
        const [user] =
          "user_id" in body
            ? await tx.select().from(users).where(eq(users.id, body.user_id)).limit(1)
            : await tx.select().from(users).where(sql`lower(${users.email}) = ${body.email.toLowerCase()}`).limit(1);
        if (!user || user.status !== "active") throw new ApiError("NOT_FOUND", "No active CONFLUX user matches.");

        const [existing] = await tx
          .select()
          .from(projectMembers)
          .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, user.id)))
          .limit(1);
        if (existing?.status === "active") throw new ApiError("CONFLICT", "That user is already a member.");
        if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");

        // An invitation, never an instant membership: they join only by accepting it
        // (`/me/invitations/{id}/accept`). Inviting again renews it (new role, new expiry).
        const [inviter] = await tx.select({ name: users.displayName }).from(users).where(eq(users.id, tenant.userId)).limit(1);
        const now = new Date();
        const fields = {
          role: body.role,
          invitedBy: tenant.userId,
          projectName: project.name,
          inviterName: inviter?.name ?? "A teammate",
          createdAt: now,
          expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
        };
        await tx
          .insert(projectInvitations)
          .values({ id: newId("invitation"), organizationId: project.organizationId, projectId: project.id, inviteeUserId: user.id, ...fields })
          .onConflictDoUpdate({ target: [projectInvitations.projectId, projectInvitations.inviteeUserId], set: fields });
        const evt = await appendEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "member.invited",
          actor: actorOf(tenant),
          correlationId: request.id,
          payload: { user_id: user.id, role: body.role },
          activity: { resourceType: "member", resourceId: user.id, summary: `Invited ${user.displayName} as ${body.role}` },
        });
        const invite = (await invitationRows(tx, project.id)).find((i) => i.inv.inviteeUserId === user.id)!;
        return { invite, sequence: evt.sequence };
      });
      return ok(request, reply, invitedDto(result.invite), { status: 201, meta: { event_sequence: result.sequence } });
    });

    r.patch("/projects/:projectId/members/:userId", { ...guard, schema: { params: memberParams, body: updateMemberBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const { userId } = request.params;
      const newRole = request.body.role;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project, role: actorRole } = await requireProjectAccess(tx, tenant, request.params.projectId, "members.manage", { forUpdate: true });
        const [target] = await tx
          .select()
          .from(projectMembers)
          .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId), eq(projectMembers.status, "active")))
          .limit(1);
        if (!target) throw new ApiError("NOT_FOUND");
        const current = target.role as Role;
        if (!canGrant(actorRole, current) || !canGrant(actorRole, newRole)) throw new ApiError("FORBIDDEN", "You cannot change a role above your own.");
        if (current === "owner" && newRole !== "owner" && (await activeOwnerCount(tx, project.id)) <= 1) {
          throw new ApiError("CONFLICT", "A project needs at least one owner.");
        }
        if (current === newRole) return { sequence: project.eventSequence };
        await tx
          .update(projectMembers)
          .set({ role: newRole, version: sql`${projectMembers.version} + 1`, updatedAt: new Date() })
          .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)));
        const evt = await appendEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "member.updated",
          actor: actorOf(tenant),
          correlationId: request.id,
          payload: { user_id: userId, role: newRole, previous_role: current },
          activity: { resourceType: "member", resourceId: userId, summary: `Changed role from ${current} to ${newRole}` },
        });
        return { sequence: evt.sequence };
      });
      const rows = await withTenant(db, tenant, (tx) => memberRows(tx, request.params.projectId));
      return ok(request, reply, memberDto(rows.find((m) => m.userId === userId)!), { meta: { event_sequence: result.sequence } });
    });

    r.delete("/projects/:projectId/members/:userId", { ...guard, schema: { params: memberParams } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const { userId } = request.params;
      const self = userId === tenant.userId;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project, role: actorRole } = await requireProjectAccess(tx, tenant, request.params.projectId, self ? "project.read" : "members.manage", {
          forUpdate: true,
        });
        const [target] = await tx
          .select()
          .from(projectMembers)
          .where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId), eq(projectMembers.status, "active")))
          .limit(1);
        if (!target && !self) {
          // Not a member yet: cancel their pending invitation, if any.
          const [cancelled] = await tx
            .delete(projectInvitations)
            .where(and(eq(projectInvitations.projectId, project.id), eq(projectInvitations.inviteeUserId, userId)))
            .returning();
          if (cancelled) {
            const evt = await appendEvent(tx, {
              organizationId: project.organizationId,
              projectId: project.id,
              type: "member.invitation_cancelled",
              actor: actorOf(tenant),
              correlationId: request.id,
              payload: { user_id: userId },
              activity: { resourceType: "member", resourceId: userId, summary: "Cancelled an invitation" },
            });
            return { sequence: evt.sequence };
          }
        }
        if (!target) throw new ApiError("NOT_FOUND");
        const targetRole = target.role as Role;
        if (!self && !canGrant(actorRole, targetRole)) throw new ApiError("FORBIDDEN", "You cannot remove someone above your role.");
        if (targetRole === "owner" && (await activeOwnerCount(tx, project.id)) <= 1) {
          throw new ApiError("CONFLICT", "A project needs at least one owner.");
        }
        await tx.delete(projectMembers).where(and(eq(projectMembers.projectId, project.id), eq(projectMembers.userId, userId)));
        const evt = await appendEvent(tx, {
          organizationId: project.organizationId,
          projectId: project.id,
          type: "member.removed",
          actor: actorOf(tenant),
          correlationId: request.id,
          payload: { user_id: userId, previous_role: targetRole },
          activity: { resourceType: "member", resourceId: userId, summary: self ? "Left the project" : "Removed a member" },
        });
        return { sequence: evt.sequence };
      });
      return ok(request, reply, { removed: true }, { meta: { event_sequence: result.sequence } });
    });

    // api.md #27 — constrained event replay for authorized members
    r.get("/projects/:projectId/events", { ...guard, schema: { params: projectIdParams, querystring: eventsQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const { after_sequence: after, limit } = request.query;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "events.read");
        const rows = await tx
          .select()
          .from(projectEvents)
          .where(and(eq(projectEvents.projectId, project.id), gt(projectEvents.sequence, after)))
          .orderBy(asc(projectEvents.sequence))
          .limit(limit + 1);
        return { rows, head: project.eventSequence };
      });
      const events = result.rows.slice(0, limit).map(toEventDto);
      return ok(request, reply, events, {
        meta: { head_sequence: result.head, has_more: result.rows.length > limit, next_after: events.at(-1)?.sequence ?? after },
      });
    });

    // api.md #28 — sync bootstrap: replay when close enough, otherwise a consistent snapshot
    r.get("/projects/:projectId/sync/bootstrap", { ...guard, schema: { params: projectIdParams, querystring: bootstrapQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const after = request.query.after;
      const data = await withTenant(
        db,
        tenant,
        async (tx) => {
          const { project, role } = await requireProjectAccess(tx, tenant, request.params.projectId, "events.read");
          const head = project.eventSequence;
          if (after <= head && head - after <= REPLAY_MAX_EVENTS) {
            const rows = await tx
              .select()
              .from(projectEvents)
              .where(and(eq(projectEvents.projectId, project.id), gt(projectEvents.sequence, after)))
              .orderBy(asc(projectEvents.sequence));
            return { mode: "REPLAY" as const, head_sequence: head, events: rows.map(toEventDto) };
          }
          // Snapshot and head come from the same REPEATABLE READ transaction (database.md #38).
          const [members, taskRows] = await Promise.all([memberRows(tx, project.id), tx.select().from(tasks).where(eq(tasks.projectId, project.id))]);
          return {
            mode: "SNAPSHOT_REQUIRED" as const,
            head_sequence: head,
            snapshot_sequence: head,
            snapshot: {
              project: projectDto(project, role),
              members: members.map(memberDto),
              tasks: taskRows.map((t) => ({ task_id: t.id, title: t.title, status: t.status, priority: t.priority, version: t.version })),
            },
            events: [],
          };
        },
        { isolationLevel: "repeatable read" },
      );
      return ok(request, reply, data);
    });
  };
}
