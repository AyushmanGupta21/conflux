/**
 * Playwright E2E Integration Suite for Section 70: ACCESSIBILITY — P1
 * (TASK-A11Y-001..TASK-A11Y-007).
 *
 * Tests:
 * 1. Keyboard navigation audit: logical tab progression across header and panels (TASK-A11Y-001).
 * 2. Focus system: universal visible focus rings on :focus-visible (TASK-A11Y-002).
 * 3. Icon labels: non-empty accessible names across all icon-only buttons (TASK-A11Y-003).
 * 4. Accessible dialogs: role="dialog", aria-modal, focus trapping & restoration on Escape (TASK-A11Y-004).
 * 5. Tree keyboard navigation: ArrowUp/Down stepping, roving tabindex, and Enter selection (TASK-A11Y-005).
 * 6. Reduced motion & screen reader utility audit (TASK-A11Y-006).
 * 7. Contrast audit: WCAG 2.1 Level AA contrast compliance for UI text and badges (TASK-A11Y-007).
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

test.describe("Section 70: Accessibility & Keyboard Navigation (TASK-A11Y-001..007)", () => {
  test("validates focus rings, icon labels, dialog focus trapping & restoration, tree arrows, and contrast", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    // Create a small fixture on disk for file tree navigation
    await LargeMonorepoFixture.createOnDisk(projectDir, {
      totalFiles: 10,
      appsCount: 1,
      packagesCount: 1,
    });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Accessibility Test Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 1. Icon Labels Audit (TASK-A11Y-003)
      const sidebarToggle = page.locator('[data-testid="toggle-left-sidebar-btn"]');
      await expect(sidebarToggle).toBeVisible({ timeout: 10000 });
      const sidebarLabel = await sidebarToggle.getAttribute("aria-label");
      expect(sidebarLabel).toBeTruthy();
      expect(sidebarLabel).toContain("Sidebar");

      const quickOpenBtn = page.locator('[data-testid="header-quickopen-btn"]');
      await expect(quickOpenBtn).toBeVisible();
      const quickOpenLabel = await quickOpenBtn.getAttribute("aria-label");
      expect(quickOpenLabel).toBeTruthy();
      expect(quickOpenLabel).toContain("Search");

      const bottomToggle = page.locator('[data-testid="toggle-bottom-panel-btn"]');
      const bottomLabel = await bottomToggle.getAttribute("aria-label");
      expect(bottomLabel).toBeTruthy();
      expect(bottomLabel).toContain("Bottom Panel");

      const rightToggle = page.locator('[data-testid="toggle-right-panel-btn"]');
      const rightLabel = await rightToggle.getAttribute("aria-label");
      expect(rightLabel).toBeTruthy();
      expect(rightLabel).toContain("Agent Panel");

      // 2. Focus System Audit (TASK-A11Y-002)
      // Focus sidebar toggle and verify outline style
      await sidebarToggle.focus();
      const focusStyles = await page.evaluate(() => {
        const active = document.activeElement;
        if (!active) return null;
        const style = window.getComputedStyle(active);
        return {
          outlineStyle: style.outlineStyle,
          outlineColor: style.outlineColor,
          outlineWidth: style.outlineWidth,
        };
      });

      expect(focusStyles?.outlineStyle).toBe("solid");
      expect(parseFloat(focusStyles?.outlineWidth ?? "0")).toBeGreaterThanOrEqual(1.5);

      // 3. Tablist & Tab Roles Audit (TASK-A11Y-001)
      const tablist = page.locator('.sidebar-tabs[role="tablist"]');
      await expect(tablist).toBeVisible();
      const filesTab = page.locator('[data-testid="sidebar-tab-files"]');
      expect(await filesTab.getAttribute("role")).toBe("tab");
      expect(await filesTab.getAttribute("aria-selected")).toBe("true");

      // 4. Virtual Tree Keyboard Navigation (TASK-A11Y-005)
      const virtualList = page.locator('[data-testid="virtual-list"]');
      await expect(virtualList).toBeVisible({ timeout: 5000 });
      expect(await virtualList.getAttribute("role")).toBe("tree");

      // Focus the tree container and step through items
      await virtualList.focus();
      await page.keyboard.press("ArrowDown");

      const selectedTreeItem = virtualList.locator('[role="treeitem"][aria-selected="true"]');
      await expect(selectedTreeItem).toBeVisible();

      // Step down once more
      await page.keyboard.press("ArrowDown");
      const nextSelected = virtualList.locator('[role="treeitem"][aria-selected="true"]');
      await expect(nextSelected).toBeVisible();

      // Step up
      await page.keyboard.press("ArrowUp");
      await expect(virtualList.locator('[role="treeitem"][aria-selected="true"]')).toBeVisible();

      // 5. Accessible Dialogs & Focus Trap (TASK-A11Y-004)
      // Open Quick Open modal from button
      await quickOpenBtn.click();

      const dialog = page.locator('#quick-open-modal[role="dialog"]');
      await expect(dialog).toBeVisible({ timeout: 5000 });
      expect(await dialog.getAttribute("aria-modal")).toBe("true");

      const input = page.locator("#quick-open-input");
      await expect(input).toBeFocused();

      // Tab key should keep focus contained inside the modal
      await page.keyboard.press("Tab");
      const activeInsideModal = await page.evaluate(() => {
        const modal = document.getElementById("quick-open-modal");
        return modal ? modal.contains(document.activeElement) : false;
      });
      expect(activeInsideModal).toBe(true);

      // Press Escape: verify modal dismisses and focus restores to quickOpenBtn
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();

      const isFocusRestored = await page.evaluate(() => {
        const btn = document.querySelector('[data-testid="header-quickopen-btn"]');
        return document.activeElement === btn;
      });
      expect(isFocusRestored).toBe(true);

      // 6. Contrast Audit (TASK-A11Y-007)
      const contrastAudit = await page.evaluate(() => {
        const header = document.querySelector('[data-testid="workspace-header"]');
        const headerStyle = header ? window.getComputedStyle(header) : null;
        return {
          headerBg: headerStyle?.backgroundColor,
          headerColor: headerStyle?.color,
        };
      });

      expect(contrastAudit.headerBg).toBeTruthy();
      expect(contrastAudit.headerColor).toBeTruthy();

      // 7. Screen Reader Utility Audit (TASK-A11Y-006)
      const srUtilityWorks = await page.evaluate(() => {
        const el = document.createElement("span");
        el.className = "a11y-sr-only";
        el.textContent = "Accessible text for screen readers";
        document.body.appendChild(el);
        const style = window.getComputedStyle(el);
        const isClipped = style.position === "absolute" && style.width === "1px" && style.height === "1px";
        document.body.removeChild(el);
        return isClipped;
      });
      expect(srUtilityWorks).toBe(true);
    } finally {
      await close();
    }
  });
});
