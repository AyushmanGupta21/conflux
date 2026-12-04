import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

test.describe("verification diagnostics (Problems panel)", () => {
  test("runs typecheck, parses tsc-style diagnostics, lists them in the Problems tab, and opens the file on click", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();

    // A fake "typecheck" script that emits one real tsc-style diagnostic
    // line and fails — this exercises the real resolveDefaultCommand ->
    // npm run typecheck -> raw output -> diagnostics parser pipeline
    // end-to-end, without depending on a real TypeScript project existing.
    await writeFile(
      join(projectDir, "package.json"),
      JSON.stringify({ name: "diagnostics-demo", scripts: { typecheck: "node fake-tsc.js" } }, null, 2),
    );
    await writeFile(
      join(projectDir, "fake-tsc.js"),
      "console.error(\"src/broken.ts(4,9): error TS2322: Type 'string' is not assignable to type 'number'.\");\nprocess.exit(1);\n",
    );
    await mkdir(join(projectDir, "src"));
    await writeFile(join(projectDir, "src", "broken.ts"), "const x: number = 'not a number';\n");

    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await expect(window.locator("#verification-badge-btn")).toBeVisible();
    await window.locator("#verification-badge-btn").click();
    await window.getByRole("menuitem", { name: "Run Typecheck" }).click();

    await expect(window.locator("#verification-badge-btn")).toContainText("Checks failed", { timeout: 15000 });

    await openSidebarView(window, "problems");
    const problemItem = window.locator("[data-testid='problem-item']").first();
    await expect(problemItem).toBeVisible({ timeout: 5000 });
    await expect(problemItem).toContainText("TS2322");
    await expect(problemItem).toContainText("src/broken.ts:4:9");

    await problemItem.click();
    await expect(window.getByRole("tab", { name: /broken\.ts/ })).toBeVisible({ timeout: 5000 });

    await close();
  });

  test("shows an empty state in the Problems tab before any verification has run", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await openSidebarView(window, "problems");
    await expect(window.locator(".problems-panel")).toContainText("No verification yet");

    await close();
  });
});
