/**
 * People and Getting started (docs/research/design-plan.md, phase F), the paths that need no
 * backend: the checklist's progress comes from the app's real state (a fresh profile has none
 * of the five steps; starting an agent session and saving a model key each tick one, and the
 * activity-bar entry counts them); the People page explains that a signed-out folder is not
 * linked to a team, and its actions lead to the right place.
 */
import { test, expect, type Page } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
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

async function openChecklistFromPalette(window: Page): Promise<void> {
  await openCommandPalette(window);
  await window.locator("#quick-open-input").fill(">Getting Started");
  const command = window.locator("[data-testid='command-help.gettingStarted']");
  await expect(command).toContainText("Help: Getting Started");
  await command.click();
  await expect(window.getByTestId("getting-started-dialog")).toBeVisible();
}

test.describe("people and getting started", () => {
  test("checklist progress follows real state; People explains a folder not linked to a team", async () => {
    test.setTimeout(120_000);
    const userDataDir = await createTempUserDataDir();
    const projectDir = await createProjectDir();
    await writeFile(join(projectDir, "README.md"), "# People\n");
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "demo", gitRoot: null });

    const { app, close } = await launchApp([], userDataDir);
    const window = await app.firstWindow();
    await expect(window.getByTestId("sessions-home")).toBeVisible({ timeout: 20_000 });

    // A fresh profile: signed out, folder not linked, no key, no run, nobody invited.
    const rail = window.getByTestId("activity-getting-started");
    await expect(rail).toBeVisible();
    await rail.click();
    const dialog = window.getByTestId("getting-started-dialog");
    await expect(dialog).toBeVisible();
    for (const id of ["sign-in", "folder", "model", "session", "invite"]) {
      await expect(dialog.getByTestId(`getting-started-step-${id}`)).toHaveAttribute("data-status", "todo", { timeout: 15_000 });
    }
    await expect(dialog.getByTestId("getting-started-progress")).toHaveText("0/5");
    await expect(rail).toHaveAttribute("data-done", "0");
    await expect(window.getByTestId("activity-getting-started-progress")).toHaveText("0/5");
    // Steps that cannot be taken yet say why; the finished checklist is the only one that can be hidden.
    const folder = dialog.getByTestId("getting-started-step-folder");
    await expect(folder.getByTestId("getting-started-step-detail")).toHaveText(`${basename(projectDir)} is open but not linked to a shared project yet.`);
    await expect(folder.getByTestId("getting-started-action-folder")).toBeDisabled();
    await expect(folder.getByTestId("getting-started-step-reason")).toHaveText("Sign in first.");
    await expect(dialog.getByTestId("getting-started-action-invite")).toBeDisabled();
    await expect(dialog.getByTestId("getting-started-step-invite").getByTestId("getting-started-step-reason")).toHaveText("Link a folder first.");
    await expect(dialog.getByTestId("getting-started-dismiss")).toHaveCount(0);
    // The sign-in action opens the account dialog.
    await dialog.getByTestId("getting-started-action-sign-in").click();
    await expect(dialog).toHaveCount(0);
    await expect(window.getByTestId("account-dialog")).toBeVisible();
    await window.keyboard.press("Escape");
    await expect(window.getByTestId("account-dialog")).toHaveCount(0);

    // "New session" leads to the Sessions home; a run started there ticks the step.
    await rail.click();
    await dialog.getByTestId("getting-started-action-session").click();
    await expect(dialog).toHaveCount(0);
    const home = window.getByTestId("sessions-home");
    await expect(home).toBeVisible();
    await home.getByTestId("sessions-new-btn").click();
    const newDialog = window.getByTestId("sessions-new-dialog");
    await newDialog.getByTestId("sessions-new-task").fill("Create notes.txt");
    await newDialog.getByTestId("sessions-new-start").click();
    await expect(newDialog).toHaveCount(0, { timeout: 15_000 });
    await expect(rail).toHaveAttribute("data-done", "1", { timeout: 20_000 });
    await expect(window.getByTestId("activity-getting-started-progress")).toHaveText("1/5");

    // "Add a key" opens the model settings; a saved key ticks the step (the key stays in the app).
    await openChecklistFromPalette(window);
    await expect(dialog.getByTestId("getting-started-step-session")).toHaveAttribute("data-status", "done");
    await expect(dialog.getByTestId("getting-started-progress")).toHaveText("1/5");
    await dialog.getByTestId("getting-started-action-model").click();
    const model = window.getByTestId("model-settings-dialog");
    await expect(model).toBeVisible();
    await model.getByTestId("model-auto-key-groq").click();
    await model.getByTestId("model-api-key-input").fill("gsk_e2e_not_a_real_key_0000");
    await model.getByTestId("model-save-key-btn").click();
    await expect(model.getByText(/Key ending in/)).toBeVisible({ timeout: 10_000 });
    await window.keyboard.press("Escape");
    await expect(model).toHaveCount(0);
    await expect(rail).toHaveAttribute("data-done", "2", { timeout: 10_000 });
    await rail.click();
    await expect(dialog.getByTestId("getting-started-step-model")).toHaveAttribute("data-status", "done");
    await expect(dialog.getByTestId("getting-started-step-model").getByTestId("getting-started-step-detail")).toHaveText(/^Key added for Groq/);
    await expect(dialog.getByTestId("getting-started-progress")).toHaveText("2/5");
    await dialog.getByTestId("getting-started-close").click();
    await expect(dialog).toHaveCount(0);

    // People: signed out, so the folder is not linked to a team; the page says so and offers sign-in.
    await window.getByTestId("sidebar-tab-people").click();
    const people = window.getByTestId("people-page");
    await expect(people).toBeVisible();
    await expect(window.getByTestId("sidebar-tab-people")).toHaveAttribute("aria-selected", "true");
    // People and Sessions share the editor group: one at a time.
    await expect(window.getByTestId("sessions-home")).toHaveCount(0);
    await expect(window.getByTestId("sidebar-tab-sessions")).toHaveAttribute("aria-selected", "false");
    await expect(people.getByRole("heading", { name: "People" })).toBeVisible();
    const state = people.getByTestId("people-state");
    await expect(state).toHaveAttribute("data-state", "signed-out");
    await expect(state).toContainText(`${basename(projectDir)} is not shared with a team yet`);
    await expect(state).toContainText("link this folder to a shared project");
    await expect(people.getByTestId("people-invite-btn")).toHaveCount(0);
    await people.getByTestId("people-sign-in").click();
    await expect(window.getByTestId("account-dialog")).toBeVisible();
    await window.keyboard.press("Escape");
    await expect(window.getByTestId("account-dialog")).toHaveCount(0);

    // Keyboard: Escape closes the page; the palette brings it back.
    await people.getByTestId("people-sign-in").focus();
    await window.keyboard.press("Escape");
    await expect(people).toHaveCount(0);
    await openCommandPalette(window);
    await window.locator("#quick-open-input").fill(">Show People");
    const showPeople = window.locator("[data-testid='command-view.showPeople']");
    await expect(showPeople).toContainText("View: Show People");
    await showPeople.click();
    await expect(window.getByTestId("people-page")).toBeVisible();
    await window.getByTestId("people-close").click();
    await expect(window.getByTestId("people-page")).toHaveCount(0);

    await close();
  });
});
