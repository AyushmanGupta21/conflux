import { test, expect, type Page } from "@playwright/test";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

function normalizeNbsp(text: string): string {
  return text.replace(/ /g, " ");
}

async function expectEditorToContain(window: Page, substring: string): Promise<void> {
  await expect(async () => {
    const editorText = await window.locator(".view-lines").innerText();
    expect(normalizeNbsp(editorText)).toContain(substring);
  }).toPass({ timeout: 5000 });
}

test.describe("editor", () => {
  test("opens a file, edits it, and saves with Ctrl+S", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    const filePath = join(projectDir, "notes.txt");
    await writeFile(filePath, "original content");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await window.getByRole("button", { name: /notes\.txt/ }).click();
    await expectEditorToContain(window, "original content");

    await window.locator(".monaco-editor").click();
    await window.keyboard.press("Control+A");
    await window.keyboard.type("edited content");
    await window.keyboard.press("Control+S");

    await expect(async () => {
      const onDisk = await readFile(filePath, "utf-8");
      expect(onDisk).toBe("edited content");
    }).toPass({ timeout: 5000 });

    // The dirty indicator should clear once the save round trip completes.
    await expect(window.locator(".editor-tab-dirty")).toHaveCount(0);

    await close();
  });

  test("reloads a clean (non-dirty) tab silently when the file changes on disk", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    const filePath = join(projectDir, "notes.txt");
    await writeFile(filePath, "version one");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await window.getByRole("button", { name: /notes\.txt/ }).click();
    await expectEditorToContain(window, "version one");

    await writeFile(filePath, "version two, changed externally");

    await expectEditorToContain(window, "version two, changed externally");
    // A silent reload must not raise the conflict banner.
    await expect(window.locator(".editor-conflict-banner")).toHaveCount(0);

    // An atomic replace (a temporary file renamed over it, as an applied teammate's changeset is
    // written) reports "deleted", then "created": the tab still just shows the new text, no bar.
    const tmp = join(projectDir, ".notes.txt.replace-tmp");
    await writeFile(tmp, "version three, replaced atomically");
    await rename(tmp, filePath);
    await expectEditorToContain(window, "version three, replaced atomically");
    await window.waitForTimeout(1_000);
    await expect(window.locator(".editor-conflict-banner")).toHaveCount(0);
    await expect(window.locator(".editor-tab-dirty")).toHaveCount(0);

    await close();
  });

  test("flags a conflict instead of silently overwriting unsaved edits", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    const filePath = join(projectDir, "notes.txt");
    await writeFile(filePath, "original content");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await window.getByRole("button", { name: /notes\.txt/ }).click();
    await expectEditorToContain(window, "original content");

    await window.locator(".monaco-editor").click();
    await window.keyboard.type("my local edit ");

    await writeFile(filePath, "changed externally while dirty");

    await expect(window.locator(".editor-conflict-banner")).toBeVisible({ timeout: 5000 });
    // The dirty local buffer must still show the user's own edit, not the external change.
    await expectEditorToContain(window, "my local edit");

    await close();
  });

  test("restores open tabs and the active file after restart", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "a.txt"), "file a");
    await writeFile(join(projectDir, "b.txt"), "file b");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const first = await launchApp([], userDataDir);
    const firstWindow = await first.app.firstWindow();
    await firstWindow.getByRole("button", { name: /^a\.txt$/ }).click();
    await firstWindow.getByRole("button", { name: /^b\.txt$/ }).click();

    // Let the debounced editor-state save land before closing.
    await new Promise((resolve) => setTimeout(resolve, 800));
    await first.app.close();

    const second = await launchApp([], userDataDir);
    const secondWindow = await second.app.firstWindow();

    // Scope to tab elements specifically — "a.txt"/"b.txt" also match the
    // file-tree's own buttons and the tab's "Close a.txt" aria-label.
    await expect(secondWindow.getByRole("tab", { name: /a\.txt/ })).toBeVisible();
    await expect(secondWindow.getByRole("tab", { name: /b\.txt/ })).toBeVisible();
    await expectEditorToContain(secondWindow, "file b");

    await second.close();
  });
});
