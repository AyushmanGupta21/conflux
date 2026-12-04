import { and, eq } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { memberships, projectMembers, projects, withTenantTx, type Database, type Tx } from "@conflux/db";
import { canInOrg, canInProject, hasRole, ROLE_RANK, type OrgPermission, type ProjectPermission, type Role } from "@conflux/permissions";
import { ApiError } from "../errors";
import { withDeferredEvents } from "../events/eventStore";

/**
 * Tenant boundary (TASK-API-005) and authorization (TASK-API-004).
 *
 * After authentication, `resolveTenant` loads the caller's active organization
 * memberships; every data access then runs in `withTenant`, which scopes the
 * transaction (RLS) to exactly those organizations. Project handlers additionally call
 * `requireProjectAccess`, which returns 404 to non-members (no existence leak,
 * security.md #133) and 403 to members whose role lacks the permission.
 */
export interface Tenant {
  userId: string;
  orgIds: string[];
  orgRoles: Map<string, Role>;
}

declare module "fastify" {
  interface FastifyRequest {
    tenant: Tenant | null;
  }
  interface FastifyInstance {
    resolveTenant: (request: FastifyRequest) => Promise<void>;
  }
}

export function registerTenantBoundary(app: FastifyInstance, db: Database): void {
  app.decorateRequest("tenant", null);
  app.decorate("resolveTenant", async (request: FastifyRequest) => {
    if (!request.auth) throw new ApiError("AUTH_REQUIRED");
    const userId = request.auth.userId;
    const rows = await withTenantTx(db, { orgIds: [], userId }, (tx) =>
      tx
        .select({ organizationId: memberships.organizationId, role: memberships.role })
        .from(memberships)
        .where(and(eq(memberships.userId, userId), eq(memberships.status, "active"))),
    );
    request.tenant = {
      userId,
      orgIds: rows.map((r) => r.organizationId),
      orgRoles: new Map(rows.map((r) => [r.organizationId, r.role as Role])),
    };
  });
}

export function requireTenant(request: FastifyRequest): Tenant {
  if (!request.tenant) throw new ApiError("AUTH_REQUIRED");
  return request.tenant;
}

/**
 * Runs `fn` in a transaction that can only see the caller's organizations. Project events the
 * handler queues are written last, right before commit (`withDeferredEvents`), so the
 * project's event-sequence lock is held as briefly as possible.
 */
export function withTenant<T>(
  db: Database,
  tenant: Tenant,
  fn: (tx: Tx) => Promise<T>,
  options: { isolationLevel?: "read committed" | "repeatable read" | "serializable" } = {},
): Promise<T> {
  return withTenantTx(db, { orgIds: tenant.orgIds, userId: tenant.userId, ...options }, (tx) => withDeferredEvents(tx, fn));
}

export function requireOrgPermission(tenant: Tenant, organizationId: string, permission: OrgPermission): Role {
  const role = tenant.orgRoles.get(organizationId);
  if (!role) throw new ApiError("NOT_FOUND");
  if (!canInOrg(role, permission)) throw new ApiError("FORBIDDEN");
  return role;
}

export interface ProjectAccess {
  project: typeof projects.$inferSelect;
  /** Effective role: project role, raised to the org role for org admins/owners. */
  role: Role;
}

/**
 * Loads a project the caller may see and checks `permission`. Org admins and owners
 * can administer every project in their organization.
 */
export async function requireProjectAccess(
  tx: Tx,
  tenant: Tenant,
  projectId: string,
  permission: ProjectPermission,
  options: { forUpdate?: boolean } = {},
): Promise<ProjectAccess> {
  const query = tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
  const [project] = options.forUpdate ? await query.for("update") : await query;
  if (!project) throw new ApiError("NOT_FOUND");

  const [member] = await tx
    .select({ role: projectMembers.role, status: projectMembers.status })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.userId, tenant.userId)))
    .limit(1);
  const projectRole = member?.status === "active" ? (member.role as Role) : null;
  const orgRole = tenant.orgRoles.get(project.organizationId) ?? null;
  const orgAdminRole = orgRole && hasRole(orgRole, "admin") ? orgRole : null;

  const candidates = [projectRole, orgAdminRole].filter((r): r is Role => r !== null);
  if (candidates.length === 0) throw new ApiError("NOT_FOUND");
  const role = candidates.reduce((a, b) => (ROLE_RANK[a] >= ROLE_RANK[b] ? a : b));
  if (!canInProject(role, permission)) throw new ApiError("FORBIDDEN");
  return { project, role };
}
