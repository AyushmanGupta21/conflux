/**
 * CONFLUX role model for server-side authorization (docs/security.md #18-#19,
 * docs/api.md #8). Roles match the desktop RBAC hierarchy
 * (apps/desktop/src-tauri/src/ipc/policy.rs): member < developer < reviewer <
 * maintainer < admin < owner. Every API handler enforces these; UI visibility is
 * never the control.
 */
export const ROLES = ["member", "developer", "reviewer", "maintainer", "admin", "owner"] as const;
export type Role = (typeof ROLES)[number];

export const ROLE_RANK: Readonly<Record<Role, number>> = {
  member: 10,
  developer: 20,
  reviewer: 30,
  maintainer: 40,
  admin: 50,
  owner: 60,
};

/** Minimum project role for each project-scoped permission. */
export const PROJECT_PERMISSIONS = {
  "project.read": "member",
  "project.write": "maintainer",
  "project.archive": "admin",
  /** Project-wide policies such as sharing agents' changes between devices. */
  "project.settings": "admin",
  "members.read": "member",
  "members.manage": "admin",
  "task.read": "member",
  "task.write": "developer",
  "task.assign": "developer",
  "events.read": "member",
  /** The project's team chat: every member reads and writes it (people only, never agents). */
  "chat.read": "member",
  "chat.write": "member",
} as const satisfies Record<string, Role>;

/** Minimum organization role for each organization-scoped permission. */
export const ORG_PERMISSIONS = {
  "project.create": "developer",
  "org.manage": "admin",
} as const satisfies Record<string, Role>;

export type ProjectPermission = keyof typeof PROJECT_PERMISSIONS;
export type OrgPermission = keyof typeof ORG_PERMISSIONS;

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function hasRole(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export function canInProject(role: Role, permission: ProjectPermission): boolean {
  return hasRole(role, PROJECT_PERMISSIONS[permission]);
}

export function canInOrg(role: Role, permission: OrgPermission): boolean {
  return hasRole(role, ORG_PERMISSIONS[permission]);
}

/**
 * Whether `actor` may give someone `target`: never above your own role, and only an
 * owner can create another owner (prevents privilege escalation through membership edits).
 */
export function canGrant(actor: Role, target: Role): boolean {
  if (target === "owner") return actor === "owner";
  return ROLE_RANK[actor] >= ROLE_RANK[target];
}
