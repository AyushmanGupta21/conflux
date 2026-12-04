import { expect, type Page } from "@playwright/test";

/**
 * Workspace tools (security, toolchain, limits, resource queue, recovery, audit) live in the
 * activity bar's Settings (gear) menu, as in VS Code. Opens the menu and activates one item.
 */
export async function openFromSettingsMenu(page: Page, itemSelector: string): Promise<void> {
  await page.getByTestId("activity-settings-btn").click();
  const item = page.locator(itemSelector);
  await expect(item).toBeVisible({ timeout: 10_000 });
  await item.click();
}

/**
 * Opens a side-bar view by id. Core views are pinned in the activity bar; secondary ones
 * (problems, provenance, integrations, audit) live in the "More views" (…) menu.
 */
export async function openSidebarView(page: Page, view: string): Promise<void> {
  const pinned = page.getByTestId(`sidebar-tab-${view}`);
  if (await pinned.isVisible()) {
    await pinned.click();
    return;
  }
  await page.getByTestId("activity-more-btn").click();
  const item = page.getByTestId(`activity-more-${view}`);
  await expect(item).toBeVisible({ timeout: 10_000 });
  await item.click();
  await expect(pinned).toHaveAttribute("aria-selected", "true");
}

/**
 * Opens the bottom panel (terminal, problems, verification, timeline) with its title-bar toggle.
 * It is closed in a fresh layout, as on the website; a terminal or a panel view opens it.
 */
export async function openBottomPanel(page: Page): Promise<void> {
  const toggle = page.getByTestId("toggle-bottom-panel-btn");
  await expect(toggle).toBeVisible({ timeout: 10_000 });
  if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.click();
  await expect(page.getByTestId("bottom-panel")).toBeVisible({ timeout: 10_000 });
}
