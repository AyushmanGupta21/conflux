/**
 * E2E spec for Change Provenance (Section 47, TASK-PROV-001 through TASK-PROV-006).
 * Tests tab navigation, timeline rendering, event detail modal, and command palette navigation.
 */

import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openSidebarView } from "./helpers/settingsMenu";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Change Provenance (Section 47, TASK-PROV-001..006)", () => {
  test("Provenance tab is present, renders inspector, and displays recorded events", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "demo",
      gitRoot: null,
    });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 1. Click the Provenance sidebar tab
    await openSidebarView(window, "provenance");

    // 2. Verify panel and controls render
    const panel = window.getByTestId("provenance-panel");
    await expect(panel).toBeVisible();

    const searchInput = window.getByTestId("provenance-search-input");
    await expect(searchInput).toBeVisible();

    const allFilter = window.getByTestId("filter-target-all");
    await expect(allFilter).toBeVisible();

    // 3. Record an event via preload bridge to test rendering
    await window.evaluate(async () => {
      const c = (globalThis as unknown as {
        conflux: {
          provenance: { record: (r: Record<string, unknown>) => Promise<unknown> };
          workspace: { getActive: () => Promise<{ ok: boolean; data?: { workspace?: { workspaceId: string } } }> };
        };
      }).conflux;
      const wsRes = await c.workspace.getActive();
      const wId = wsRes.data?.workspace?.workspaceId ?? "demo-ws";

      await c.provenance.record({
        workspaceId: wId,
        actorType: "agent",
        actorId: "agent-coder",
        agentName: "CoderAgent",
        agentModel: "gemini-1.5-pro",
        runId: "run-e2e-1",
        taskId: "task-e2e-1",
        targetType: "file",
        targetIdentifier: "src/engine.ts",
        action: "modify",
        beforeState: "// v1",
        afterState: "// v2",
        metadata: { diffLines: 2 },
      });
    });

    // Click refresh button or wait for reload
    const refreshBtn = window.locator("button", { hasText: "Refresh" });
    await refreshBtn.click();

    // 4. Verify card renders
    const fileTarget = window.locator("text=src/engine.ts");
    await expect(fileTarget).toBeVisible({ timeout: 5000 });
    await expect(window.locator("text=CoderAgent")).toBeVisible();

    // 5. Click card to open detail modal
    await fileTarget.click();
    const modal = window.getByTestId("provenance-detail-modal");
    await expect(modal).toBeVisible();
    await expect(modal.locator("text=run-e2e-1")).toBeVisible();

    // 6. Close modal
    const closeBtn = modal.locator("button", { hasText: "Close" });
    await closeBtn.click();
    await expect(modal).not.toBeVisible();

    await close();
  });

  test("Command palette can navigate to Provenance tab", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Open command palette
    await openCommandPalette(window);

    const quickOpenInput = window.locator("#quick-open-input");
    await expect(quickOpenInput).toBeVisible();

    // Type >Provenance
    await quickOpenInput.fill(">Provenance");
    const provItem = window.locator("[data-testid='command-view.showProvenance']");
    await expect(provItem).toBeVisible({ timeout: 5000 });
    await provItem.click();

    // Verify Provenance tab is active
    const provTab = window.getByTestId("sidebar-tab-provenance");
    await expect(provTab).toHaveAttribute("aria-selected", "true");

    await close();
  });
});
