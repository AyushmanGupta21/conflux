import { test, expect, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openCommandPalette } from "./helpers/palette";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

const README = [
  "# Project title",
  "",
  "Some **bold** text and a [link](https://example.com).",
  "",
  "- first item",
  "- second item",
  "  - nested item",
  "",
  "| Name | Qty |",
  "|:-----|----:|",
  "| apples | 3 |",
  "",
  "<script>window.__pwned = true</script>",
  "",
  "```ts",
  "const answer = 42;",
  "```",
  "",
].join("\n");

async function openFromExplorer(window: Page, name: RegExp): Promise<void> {
  await window.getByRole("button", { name }).first().click();
  await expect(window.locator(".monaco-editor").first()).toBeVisible({ timeout: 15_000 });
}

test.describe("document preview", () => {
  test.setTimeout(120_000);

  test("Markdown preview opens to the side and updates live as you type", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "README.md"), README);
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await openFromExplorer(window, /README\.md/);
    const toggle = window.getByTestId("editor-open-preview");
    await expect(toggle).toBeVisible({ timeout: 15_000 });
    await toggle.click();

    const preview = window.getByTestId("markdown-preview");
    await expect(preview).toBeVisible({ timeout: 15_000 });
    await expect(window.getByTestId("doc-preview")).toHaveAttribute("data-path", /README\.md$/);
    await expect(toggle).toHaveAttribute("aria-pressed", "true");

    // Heading (with a prefixed id), emphasis, list nesting, table with alignment, code.
    await expect(preview.getByRole("heading", { level: 1, name: "Project title" })).toHaveAttribute("id", "preview-project-title");
    await expect(preview.locator("strong", { hasText: "bold" })).toBeVisible();
    await expect(preview.locator("ul > li")).toHaveCount(3);
    await expect(preview.locator("ul ul > li", { hasText: "nested item" })).toBeVisible();
    await expect(preview.locator("th", { hasText: "Name" })).toHaveCSS("text-align", "left");
    await expect(preview.locator("td", { hasText: "3" })).toHaveCSS("text-align", "right");
    await expect(preview.locator(".md-code code")).toHaveText("const answer = 42;");
    await expect(preview.locator("[data-line]").first()).toHaveAttribute("data-line", "1");

    // Raw HTML is shown as text and never runs.
    await expect(preview.getByText("<script>window.__pwned = true</script>")).toBeVisible();
    await expect(preview.locator("script")).toHaveCount(0);
    expect(await window.evaluate(() => (window as unknown as { __pwned?: boolean }).__pwned)).toBeUndefined();

    // External links ask before leaving the app.
    await preview.getByRole("link", { name: "link" }).click();
    const confirm = window.getByTestId("doc-preview-open-link");
    await expect(confirm).toBeVisible();
    await expect(confirm).toContainText("https://example.com/");
    await confirm.getByRole("button", { name: "Cancel" }).click();
    await expect(confirm).toHaveCount(0);

    // Typing in the editor reaches the preview without saving (it reads the live buffer).
    await window.locator(".monaco-editor").first().click();
    await window.keyboard.press("Control+End");
    await window.keyboard.type("\n## Added live\n");
    await expect(preview.getByRole("heading", { level: 2, name: "Added live" })).toBeVisible({ timeout: 10_000 });

    // Clearing the file shows the empty state.
    await window.locator(".monaco-editor").first().click();
    await window.keyboard.press("Control+A");
    await window.keyboard.press("Delete");
    await expect(window.getByTestId("doc-preview-empty")).toBeVisible({ timeout: 10_000 });
    await expect(window.getByTestId("doc-preview-empty")).toContainText("Nothing to preview yet");

    // The title action closes it again.
    await toggle.click();
    await expect(window.getByTestId("doc-preview")).toHaveCount(0);

    await close();
  });

  test("Ctrl+K V and the palette command open the preview", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "notes.md"), "# Notes\n\nhello");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await openFromExplorer(window, /notes\.md/);
    await window.locator(".monaco-editor").first().click();
    await window.keyboard.press("Control+K");
    await window.keyboard.press("v");
    await expect(window.getByTestId("markdown-preview").getByRole("heading", { name: "Notes" })).toBeVisible({ timeout: 15_000 });
    await window.getByTestId("doc-preview-close").click();
    await expect(window.getByTestId("doc-preview")).toHaveCount(0);

    await openCommandPalette(window);
    await window.locator("#quick-open-input").fill(">Open preview to the side");
    const command = window.locator("[data-testid='command-markdown.openPreviewToSide']");
    await expect(command).toContainText("Markdown: Open preview to the side");
    await command.click();
    await expect(window.getByTestId("markdown-preview")).toBeVisible({ timeout: 15_000 });

    await close();
  });

  test("HTML preview renders the markup in a sandboxed frame without running scripts", async () => {
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(
      join(projectDir, "page.html"),
      '<!doctype html><html><body><h1 id="greeting">Hello from HTML</h1><script>document.getElementById("greeting").textContent = "scripted";</script></body></html>',
    );
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();

    await openFromExplorer(window, /page\.html/);
    await window.getByTestId("editor-open-preview").click();

    const frame = window.getByTestId("html-preview");
    await expect(frame).toBeVisible({ timeout: 15_000 });
    await expect(frame).toHaveAttribute("sandbox", "");
    await expect(frame).toHaveAttribute("srcdoc", /Hello from HTML/);
    await expect(window.getByTestId("doc-preview-sandbox-note")).toContainText("Scripts are not run in this preview");
    // The script in the page did not run: the heading keeps its original text.
    await expect(window.frameLocator("[data-testid='html-preview']").locator("h1")).toHaveText("Hello from HTML", { timeout: 15_000 });

    await close();
  });
});
