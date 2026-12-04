import { expect, type Page } from "@playwright/test";

/** Opens the command palette the way a user does (Ctrl+Shift+P), like VS Code. */
export async function openCommandPalette(page: Page): Promise<void> {
  await page.keyboard.press("Control+Shift+P");
  await expect(page.locator("#quick-open-modal")).toBeVisible();
}
