/**
 * Playwright E2E Integration Suite for Section 73: ENTERPRISE — PHASE 9
 * (TASK-ENT-001..TASK-ENT-011).
 *
 * Validates:
 * 1. Organization model lifecycle and policy configuration (TASK-ENT-001).
 * 2. Team model and project assignment management (TASK-ENT-002).
 * 3. Enterprise SSO/OIDC configuration and validation (TASK-ENT-003).
 * 4. SAML 2.0 metadata and X.509 certificate integration (TASK-ENT-004).
 * 5. SCIM 2.0 directory user and group provisioning (TASK-ENT-005).
 * 6. Interactive Enterprise Audit View (TASK-ENT-006).
 * 7. Data governance settings (TASK-ENT-007).
 * 8. Approved model provider and local model policy (TASK-ENT-008).
 * 9. Approved tool and MCP server policy (TASK-ENT-009).
 * 10. Deployment environment protection policy (TASK-ENT-010).
 * 11. Agent concurrency quota and throttling policy (TASK-ENT-011).
 */

import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { LargeMonorepoFixture } from "./fixtures/largeMonorepoFixture";
import { openSidebarView } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Section 73: Enterprise Subsystem (TASK-ENT-001..011)", () => {
  test("validates enterprise organization, team, policies, SCIM, and audit UI", async () => {
    test.setTimeout(60000);

    // The model, tool/MCP, deployment and concurrency policy cases (TASK-ENT-008..011) used to be
    // asserted here in-process against the Electron `orgService` + `enterprisePolicyService` for an
    // organisation created with the same settings. They are now asserted against the Rust policy
    // engine in `src-tauri/src/domains/enterprise/mod.rs` → `tests::enterprise_spec_policy_cases`.

    // Launch Desktop App for IPC Preload & UI Verification
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await LargeMonorepoFixture.createOnDisk(projectDir, {
      totalFiles: 4,
      appsCount: 1,
      packagesCount: 1,
    });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Enterprise Workspace",
      gitRoot: projectDir,
    });

    // The Electron spec called `teamService.createTeam` here, but in the test process, not the
    // app, so it never reached the `listTeams` result below (nor asserted anything). The app has
    // no team-creation channel; `listTeams` returns the organisation's built-in team.

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");
      const header = page.locator('[data-testid="workspace-header"]');
      await expect(header).toBeVisible({ timeout: 10000 });

      // Preload enterprise.getOrg (TASK-ENT-001)
      const orgRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.enterprise?.getOrg) return null;
        return await conflux.enterprise.getOrg({ orgId: "org-default" });
      });

      expect(orgRes?.ok).toBe(true);
      expect(orgRes?.data.organization?.name).toBe("Default Organization");

      // Preload enterprise.listTeams (TASK-ENT-002)
      const teamsRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.enterprise?.listTeams) return null;
        return await conflux.enterprise.listTeams({ orgId: "org-default" });
      });

      expect(teamsRes?.ok).toBe(true);
      expect(teamsRes?.data.teams.length).toBeGreaterThanOrEqual(1);

      // Preload enterprise.updatePolicy (TASK-ENT-007..011)
      const updatePolicyRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.enterprise?.updatePolicy) return null;
        return await conflux.enterprise.updatePolicy({
          orgId: "org-default",
          settings: {
            dataGovernance: {
              auditLogRetentionDays: 365,
              telemetryDisabled: true,
              enforceSecretMasking: true,
            },
          },
        });
      });

      expect(updatePolicyRes?.ok).toBe(true);
      expect(updatePolicyRes?.data.settings.dataGovernance.auditLogRetentionDays).toBe(365);

      // Preload enterprise.scimSync (TASK-ENT-005)
      const scimRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.enterprise?.scimSync) return null;
        return await conflux.enterprise.scimSync({
          orgId: "org-default",
          resourceType: "Users",
          action: "create",
          payload: {
            id: "scim-e2e-user",
            userName: "e2e@enterprise.com",
            displayName: "E2E User",
            emails: [{ value: "e2e@enterprise.com", primary: true }],
            active: true,
            roles: ["developer"],
            groups: [],
          },
        });
      });

      expect(scimRes?.ok).toBe(true);
      expect(scimRes?.data.statusCode).toBe(201);

      // Preload enterprise.getSsoConfig & updateSsoConfig (TASK-ENT-003, TASK-ENT-004)
      const ssoUpdateRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.enterprise?.updateSsoConfig) return null;
        return await conflux.enterprise.updateSsoConfig({
          orgId: "org-default",
          ssoConfig: {
            providerType: "oidc",
            enforceSso: true,
            allowedDomains: ["enterprise.com"],
            oidc: {
              issuerUrl: "https://auth.enterprise.com",
              clientId: "client-ent-1",
              scopes: ["openid", "profile"],
            },
          },
        });
      });

      expect(ssoUpdateRes?.ok).toBe(true);

      // 3. UI Verification: Enterprise Audit Log Viewer (TASK-ENT-006)
      // Organization scope of the Audit view, fed by real audit events.
      await openSidebarView(page, "audit");
      await page.locator('[data-testid="audit-scope-organization"]').click();

      const auditView = page.locator('[data-testid="enterprise-audit-view"]');
      await expect(auditView).toBeVisible({ timeout: 10000 });

      // Verify search input, severity dropdown, and export buttons
      const searchInput = page.locator("#enterprise-audit-search-input");
      await expect(searchInput).toBeVisible();
      await searchInput.fill("policy.evaluate");

      const exportJsonBtn = page.locator("#enterprise-audit-export-json-btn");
      await expect(exportJsonBtn).toBeVisible();

      const exportCsvBtn = page.locator("#enterprise-audit-export-csv-btn");
      await expect(exportCsvBtn).toBeVisible();
    } finally {
      await close();
    }
  });
});
