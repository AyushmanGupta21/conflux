/**
 * Playwright E2E Integration Suite for Section 72: AUTHORIZATION — P0
 * (TASK-AUTHZ-001..TASK-AUTHZ-006).
 *
 * Validates:
 * 1. Role-based access control (RBAC) model and permissions hierarchy (TASK-AUTHZ-001).
 * 2. Project membership enforcement and status checks (TASK-AUTHZ-002).
 * 3. Resource-level authorization for branches, sensitive files, and tools (TASK-AUTHZ-003).
 * 4. Organization isolation and cross-tenant boundary defense (TASK-AUTHZ-004).
 * 5. Server-side policy enforcement combining RBAC and ABAC attributes (TASK-AUTHZ-005).
 * 6. Desktop IPC policy interception and privilege enforcement (TASK-AUTHZ-006).
 */

import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { LargeMonorepoFixture } from "./fixtures/largeMonorepoFixture";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Section 72: Authorization & RBAC Subsystem (TASK-AUTHZ-001..006)", () => {
  test("validates RBAC hierarchy, membership enforcement, resource ACLs, tenant isolation, and desktop IPC interceptor", async () => {
    test.setTimeout(60000);

    // The RBAC hierarchy (TASK-AUTHZ-001), the protected-branch and `.env` ACLs for every role
    // (TASK-AUTHZ-003), cross-tenant denial + violation recording (TASK-AUTHZ-004) and the
    // server policy ALLOW case (TASK-AUTHZ-005) used to be asserted here in-process against the
    // Electron main-process modules. They are now asserted against the Rust implementation in
    // `src-tauri/src/domains/authz.rs` → `tests::authorization_spec_cases` and
    // `tests::server_policy_combines_rbac_and_abac`; the developer/admin
    // cases are also asserted through the running app below.

    // Launch Desktop App for IPC & Preload Integration (TASK-AUTHZ-002, TASK-AUTHZ-006)
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await LargeMonorepoFixture.createOnDisk(projectDir, {
      totalFiles: 6,
      appsCount: 1,
      packagesCount: 1,
    });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Authz Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");
      const header = page.locator('[data-testid="workspace-header"]');
      await expect(header).toBeVisible({ timeout: 10000 });

      // Preload authz.checkPermission for a non-member user
      const nonMemberCheck = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.authz?.checkPermission) return null;
        return await conflux.authz.checkPermission({
          userId: "unregistered-user",
          projectId: "arbitrary-project",
          permission: "write:files",
        });
      });

      expect(nonMemberCheck?.ok).toBe(true);
      expect(nonMemberCheck?.data.allowed).toBe(false);
      expect(nonMemberCheck?.data.reason).toContain("not a member");

      // Preload authz.checkResourceAccess for regular file
      const fileAccessResult = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.authz?.checkResourceAccess) return null;
        return await conflux.authz.checkResourceAccess({
          userId: "local-user",
          projectId: "default-project",
          resourceType: "file",
          resourceId: "src/main.ts",
          action: "write",
        });
      });

      expect(fileAccessResult?.ok).toBe(true);
      expect(fileAccessResult?.data.allowed).toBe(true);
      expect(fileAccessResult?.data.isProtected).toBe(false);

      // Preload authz.checkResourceAccess for protected branch "main"
      const branchAccessResult = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.authz?.checkResourceAccess) return null;
        return await conflux.authz.checkResourceAccess({
          userId: "local-user",
          projectId: "default-project",
          resourceType: "branch",
          resourceId: "main",
          action: "write",
        });
      });

      expect(branchAccessResult?.ok).toBe(true);
      expect(branchAccessResult?.data.isProtected).toBe(true);

      // Preload authz.listMemberships
      const membershipsResult = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.authz?.listMemberships) return null;
        return await conflux.authz.listMemberships({
          userId: "local-user",
        });
      });

      expect(membershipsResult?.ok).toBe(true);
      expect(Array.isArray(membershipsResult?.data.memberships)).toBe(true);

      // RBAC and resource ACLs through the app for real members (TASK-AUTHZ-001, TASK-AUTHZ-003).
      // SCIM provisioning (the product path for memberships) makes a developer and an admin of
      // `default-project`; the checks then run against their memberships, not the local owner.
      const rbac = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        const provision = (id: string, role: string) =>
          conflux.enterprise.scimSync({
            orgId: "org-default",
            resourceType: "Users",
            action: "create",
            payload: {
              id,
              userName: `${id}@authz.example`,
              displayName: id,
              emails: [{ value: `${id}@authz.example`, primary: true }],
              active: true,
              roles: [role],
              groups: [],
            },
          });
        const resource = (userId: string, resourceType: string, resourceId: string, action: string) =>
          conflux.authz.checkResourceAccess({ userId, projectId: "default-project", resourceType, resourceId, action });
        const devCreated = await provision("authz-dev", "developer");
        const adminCreated = await provision("authz-admin", "admin");
        return {
          devCreated,
          adminCreated,
          devWriteFiles: await conflux.authz.checkPermission({
            userId: "authz-dev",
            projectId: "default-project",
            permission: "write:files",
          }),
          devManageMembers: await conflux.authz.checkPermission({
            userId: "authz-dev",
            projectId: "default-project",
            permission: "manage:members",
          }),
          adminManageMembers: await conflux.authz.checkPermission({
            userId: "authz-admin",
            projectId: "default-project",
            permission: "manage:members",
          }),
          devMainWrite: await resource("authz-dev", "branch", "main", "write"),
          devEnvRead: await resource("authz-dev", "file", ".env", "read"),
          adminEnvRead: await resource("authz-admin", "file", ".env", "read"),
        };
      });

      expect(rbac.devCreated.ok && rbac.devCreated.data.statusCode).toBe(201);
      expect(rbac.adminCreated.ok && rbac.adminCreated.data.statusCode).toBe(201);
      expect(rbac.devWriteFiles.ok).toBe(true);
      expect(rbac.devWriteFiles.data.allowed).toBe(true);
      expect(rbac.devWriteFiles.data.role).toBe("developer");
      expect(rbac.devManageMembers.data.allowed).toBe(false);
      expect(rbac.adminManageMembers.data.allowed).toBe(true);
      expect(rbac.devMainWrite.ok).toBe(true);
      expect(rbac.devMainWrite.data.allowed).toBe(false);
      expect(rbac.devMainWrite.data.isProtected).toBe(true);
      expect(rbac.devEnvRead.data.allowed).toBe(false);
      expect(rbac.adminEnvRead.data.allowed).toBe(true);
    } finally {
      await close();
    }
  });
});
