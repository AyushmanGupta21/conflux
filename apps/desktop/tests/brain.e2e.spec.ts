/**
 * E2E spec for Project Brain (TASK-BRAIN-001 through TASK-BRAIN-008).
 * Tests tab navigation, authoring human memory, card rendering, and command palette navigation.
 */

import { test, expect } from "@playwright/test";
import { openCommandPalette } from "./helpers/palette";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Project Brain (Section 46, TASK-BRAIN-001..008)", () => {
  test("Brain tab is present, renders empty state, and allows authoring a new decision", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // 1. Click the Brain sidebar tab
    const brainTab = window.getByTestId("sidebar-tab-brain");
    await expect(brainTab).toBeVisible();
    await brainTab.click();

    // 2. Search input and Add Memory button should be visible
    const searchInput = window.getByTestId("brain-search-input");
    await expect(searchInput).toBeVisible();

    const addBtn = window.getByTestId("brain-add-memory-button");
    await expect(addBtn).toBeVisible();

    // 3. Open the Add Memory modal
    await addBtn.click();
    const modal = window.getByTestId("brain-add-modal");
    await expect(modal).toBeVisible();

    // 4. Fill in decision form
    await window.getByTestId("brain-form-title").fill("PostgreSQL Canonical State");
    await window.getByTestId("brain-form-content").fill("Use PostgreSQL for transactional multiplayer coordination.");
    await window.getByTestId("brain-form-submit").click();

    // Modal closes and memory card appears
    await expect(modal).not.toBeVisible();
    await expect(window.locator("text=PostgreSQL Canonical State")).toBeVisible();
    await expect(window.locator("text=Use PostgreSQL for transactional multiplayer coordination.")).toBeVisible();

    await close();
  });

  test("Command palette can navigate to Project Brain tab", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    // Open command palette
    await openCommandPalette(window);

    const quickOpenInput = window.locator("#quick-open-input");
    await expect(quickOpenInput).toBeVisible();

    // Type >Brain to search commands
    await quickOpenInput.fill(">Brain");
    const brainItem = window.locator("[data-testid='command-view.showBrain']");
    await expect(brainItem).toBeVisible({ timeout: 5000 });
    await brainItem.click();

    // Verify Brain tab is active
    const brainTab = window.getByTestId("sidebar-tab-brain");
    await expect(brainTab).toHaveAttribute("aria-selected", "true");

    await close();
  });
});
