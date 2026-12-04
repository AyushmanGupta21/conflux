import { test, expect } from "@playwright/test";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("workspace", () => {
  test("shows the 'no workspace open' prompt when nothing has ever been opened", async () => {
    const { app, close } = await launchApp();
    const window = await app.firstWindow();

    await expect(window.getByTestId("welcome-view")).toContainText("Build together — people and agents, one project");
    await expect(window.getByText("You have no recent folders", { exact: false })).toBeVisible();
    await expect(window.getByTestId("welcome-recent-list")).toHaveCount(0);
    await expect(window.getByTestId("welcome-open-folder-btn")).toBeVisible();

    await close();
  });

  test("opens the command palette on the Welcome screen with workspace-independent commands", async () => {
    const { app, close } = await launchApp();
    try {
      const window = await app.firstWindow();
      await expect(window.getByTestId("welcome-open-folder-btn")).toBeVisible();

      await window.keyboard.press("Control+Shift+P");
      await expect(window.locator("#quick-open-modal")).toBeVisible();
      await expect(window.getByTestId("command-workspace.openFolder")).toBeVisible();
      await expect(window.getByTestId("command-agent.configureModel")).toBeVisible();
      // Workspace-bound commands are hidden until a folder is open.
      await expect(window.getByTestId("command-verify.runTests")).toHaveCount(0);

      // Running a global command works without a workspace.
      await window.locator("#quick-open-input").fill(">model");
      await window.keyboard.press("Enter");
      await expect(window.getByTestId("model-settings-dialog")).toBeVisible();
      await window.keyboard.press("Escape");

      // Quick Open (Ctrl+P) falls back to command mode, and file search explains why it is empty.
      await window.keyboard.press("Control+P");
      await expect(window.locator("#quick-open-input")).toHaveValue(">");
      await window.locator("#quick-open-input").fill("");
      await expect(window.getByTestId("quick-open-no-workspace")).toBeVisible();
    } finally {
      await close();
    }
  });

  test("restores the last-open workspace and lists its files on launch", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "README.md"), "# Demo project");
    await mkdir(join(projectDir, "src"));
    await writeFile(join(projectDir, "src", "index.ts"), "export const hello = 'world';");

    // Restoring a workspace re-derives its display name from the folder's
    // current basename (see workspaceController.openWorkspaceAtPath) —
    // whatever name is seeded here gets overwritten, by design.
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await expect(window.getByTestId("explorer-workspace-name")).toHaveText(basename(projectDir));
    // The folder section header carries the full path as its tooltip, like VS Code.
    await expect(window.locator(".workspace-breadcrumb")).toHaveAttribute("title", projectDir);
    await expect(window.locator(".workspace-git")).toHaveText("No Git repository");
    await expect(window.getByRole("button", { name: /README\.md/ })).toBeVisible();
    await expect(window.getByRole("button", { name: /src/ })).toBeVisible();

    await close();
  });

  test("navigating into a directory and opening a file shows its content", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await mkdir(join(projectDir, "src"));
    await writeFile(join(projectDir, "src", "index.ts"), "export const hello = 'world';");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await window.getByRole("button", { name: /^src$/ }).click();
    await window.getByRole("button", { name: /index\.ts/ }).click();

    // Monaco renders each token as a separate span (and uses   for
    // some whitespace), so a literal getByText(exact source) won't match —
    // read the rendered lines' combined text instead, normalizing nbsp.
    await expect(async () => {
      const editorText = await window.locator(".view-lines").innerText();
      expect(editorText.replace(/ /g, " ")).toContain("export const hello = 'world';");
    }).toPass({ timeout: 5000 });

    await close();
  });

  test("a file created externally appears without a full reload", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    await expect(window.getByText("This folder is empty")).toBeVisible();

    await writeFile(join(projectDir, "new-file.txt"), "hello");

    await expect(window.getByRole("button", { name: /new-file\.txt/ })).toBeVisible({ timeout: 5000 });

    await close();
  });

  test("creates, renames and deletes files and folders from the explorer, and open tabs follow", async () => {
    test.setTimeout(90_000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    try {
      const window = await app.firstWindow();
      const row = (path: string) => window.locator(`[role="treeitem"][data-path="${path}"]`);
      const input = window.getByTestId("explorer-name-input");
      const error = window.getByTestId("explorer-name-error");
      await expect(window.getByTestId("explorer-empty")).toBeVisible();

      // New File from the empty folder: names are checked inline as they are typed.
      await window.getByTestId("explorer-empty-new-file").click();
      await expect(input).toBeFocused();
      await input.fill("bad<name.js");
      await expect(error).toContainText("not valid");
      await input.fill("../outside.js");
      await expect(error).toContainText("inside the workspace");
      await input.fill(".git");
      await expect(error).toContainText("Git");
      // A nested path creates the folders above it (as VS Code does) and opens the file.
      await input.fill("src/components/card.js");
      await expect(error).toHaveCount(0);
      await input.press("Enter");
      await expect(window.getByTestId("editor-tab-card.js")).toBeVisible();
      await expect(row("src/components/card.js")).toBeVisible();
      expect(existsSync(join(projectDir, "src", "components", "card.js"))).toBe(true);
      expect(existsSync(join(projectDir, "..", "outside.js"))).toBe(false);
      // The new file's editor takes the focus once it has loaded (as in VS Code).
      await expect(window.locator(".monaco-editor textarea").first()).toBeFocused();

      // Escape cancels; a name that exists is refused before anything is written.
      await window.getByTestId("explorer-new-file-btn").click();
      await input.fill("card.js");
      await expect(error).toContainText("already exists");
      await input.press("Escape");
      await expect(input).toHaveCount(0);

      // New Folder from the empty space's context menu (at the root).
      await window.getByTestId("virtual-list").click({ button: "right", position: { x: 60, y: 200 } });
      await window.getByTestId("explorer-folder-menu").getByRole("menuitem", { name: "New Folder…" }).click();
      await expect(input).toBeFocused();
      await input.fill("lib");
      await input.press("Enter");
      await expect(row("lib")).toBeVisible();
      expect(existsSync(join(projectDir, "lib"))).toBe(true);

      // Rename a file from its context menu: the open tab follows.
      await row("src/components/card.js").click({ button: "right" });
      await window.getByTestId("explorer-row-menu").getByRole("menuitem", { name: /Rename/ }).click();
      await expect(input).toHaveValue("card.js");
      await input.fill("button.js");
      await input.press("Enter");
      await expect(row("src/components/button.js")).toBeVisible();
      await expect(window.getByTestId("editor-tab-button.js")).toBeVisible();
      await expect(window.getByTestId("editor-tab-card.js")).toHaveCount(0);
      expect(existsSync(join(projectDir, "src", "components", "button.js"))).toBe(true);
      expect(existsSync(join(projectDir, "src", "components", "card.js"))).toBe(false);

      // Rename a folder with F2.
      await row("lib").click();
      await window.keyboard.press("F2");
      await expect(input).toHaveValue("lib");
      await input.fill("shared");
      await input.press("Enter");
      await expect(row("shared")).toBeVisible();
      expect(existsSync(join(projectDir, "shared"))).toBe(true);

      // Delete a folder with the Delete key: the confirmation names it and says its contents go too.
      await row("shared").click();
      await window.keyboard.press("Delete");
      const confirm = window.getByTestId("explorer-delete-confirm");
      await expect(confirm).toContainText("shared");
      await expect(confirm).toContainText("all of its contents");
      await window.getByTestId("explorer-delete-confirm-btn").click();
      await expect(row("shared")).toHaveCount(0);
      expect(existsSync(join(projectDir, "shared"))).toBe(false);

      // Deleting a file with unsaved edits warns first; the tab then closes.
      await window.locator(".monaco-editor .view-lines").click();
      await window.keyboard.type("// unsaved");
      await row("src/components/button.js").click({ button: "right" });
      await window.getByTestId("explorer-row-menu").getByRole("menuitem", { name: "Delete" }).click();
      await expect(window.getByTestId("explorer-delete-unsaved")).toContainText("button.js");
      await window.getByTestId("explorer-delete-confirm-btn").click();
      await expect(row("src/components/button.js")).toHaveCount(0);
      await expect(window.getByTestId("editor-tab-button.js")).toHaveCount(0);
      expect(existsSync(join(projectDir, "src", "components", "button.js"))).toBe(false);
    } finally {
      await close();
    }
  });

  test("virtualizes a large directory instead of rendering every entry (TASK-WORKSPACE-020)", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    const fileCount = 500;
    await Promise.all(
      Array.from({ length: fileCount }, (_, i) =>
        writeFile(join(projectDir, `file-${String(i).padStart(4, "0")}.txt`), "x"),
      ),
    );
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await expect(window.getByRole("button", { name: /file-0000\.txt/ })).toBeVisible();

    // Only a small windowed slice should ever be in the DOM at once, not
    // all `fileCount` entries — this is the actual behavior being tested,
    // not just that the list renders without crashing.
    const list = window.locator("[data-testid='virtual-list']");
    const renderedCount = await list.locator("button").count();
    expect(renderedCount).toBeGreaterThan(0);
    expect(renderedCount).toBeLessThan(fileCount / 2);

    // Scrolling reveals different entries further down the (sorted) list —
    // proving this is real windowing, not a silently truncated list.
    await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(window.getByRole("button", { name: /file-0499\.txt/ })).toBeVisible();

    await close();
  });
});
