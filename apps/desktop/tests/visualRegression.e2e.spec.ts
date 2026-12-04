/**
 * Section 87: VISUAL REGRESSION (P1).
 *
 * Captures every primary surface of the workbench at 100%, 125%, 150% and 200% zoom and
 * compares against committed baselines (tests/visualRegression.e2e.spec.ts-snapshots/).
 *
 * Determinism:
 * - fixed window size, animations disabled, caret hidden
 * - volatile content (temp paths, timestamps, ids, hashes, durations) is masked
 * - the project is generated identically for each run
 *
 * Update baselines intentionally with:
 *   npx playwright test visualRegression --update-snapshots
 */
import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { openBottomPanel, openSidebarView } from "./helpers/settingsMenu";

const ZOOMS = [1, 1.25, 1.5, 2] as const;
const WIDTH = 1440;
const HEIGHT = 900;

test.beforeEach(() => resetProjectDirs());
test.afterEach(async () => {
  await cleanupProjectDirs();
});

async function buildProject(): Promise<string> {
  const projectDir = await createProjectDir();
  await mkdir(join(projectDir, "src"), { recursive: true });
  await mkdir(join(projectDir, ".conflux"), { recursive: true });
  await writeFile(join(projectDir, "README.md"), "# Orders Platform\n\nVisual regression fixture.\n");
  await writeFile(join(projectDir, "package.json"), JSON.stringify({ name: "orders", version: "1.0.0" }, null, 2));
  await writeFile(
    join(projectDir, "src", "orders.ts"),
    [
      "export interface OrderResponse {",
      "  id: string;",
      "  total: number;",
      "}",
      "",
      "export function createOrder(id: string, total: number): OrderResponse {",
      "  return { id, total };",
      "}",
      "",
    ].join("\n"),
  );
  // Require approval for writes so the approval surface can be captured.
  await writeFile(
    join(projectDir, ".conflux", "policy.json"),
    JSON.stringify({
      version: "1.0.0",
      updatedAt: 0,
      rules: [{ ruleId: "vr-approval", name: "Approve writes", scope: "project", toolPattern: "write_file", effect: "ASK_USER", riskClass: "high" }],
    }),
  );
  return projectDir;
}

/**
 * UI scale, emulated the way Windows display scaling / WebView zoom applies it: the layout
 * viewport shrinks by the factor (captures are WIDTH/zoom x HEIGHT/zoom CSS pixels) and the
 * device pixel ratio grows by it. (CSS `zoom` on the root would not do: with standardized CSS
 * zoom, Radix/floating-ui popovers are positioned in unzoomed coordinates and land off-screen.)
 */
async function setZoom(page: Page, zoom: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: Math.round(WIDTH / zoom),
    height: Math.round(HEIGHT / zoom),
    deviceScaleFactor: zoom,
    mobile: false,
  });
  // Lay the workbench out from scratch at this size: resizing a live layout leaves the
  // proportional panels wherever the resize observers happened to settle.
  await page.reload();
  await page.waitForFunction(() => (document.getElementById("root")?.childElementCount ?? 0) > 0);
  await page.waitForTimeout(500);
}

/** Elements whose content changes between runs. */
function volatile(page: Page): Locator[] {
  return [
    page.locator(".workspace-path"),
    page.locator('[data-testid="header-quickopen-btn"]'),
    page.locator('[data-testid="explorer-workspace-name"]'),
    page.locator(".workspace-breadcrumb"),
    page.locator("time, .tabular-nums"),
    page.locator("#agent-identity-card dl"),
    page.locator("#approval-param-hash"),
    page.locator(".xterm"),
    page.locator('[data-testid="terminal-container"]'),
    page.locator(".monaco-editor .cursors-layer"),
    // Run events from the scripted agent can arrive in a different order between runs.
    page.locator('ol[aria-label="Agent activity timeline"]'),
  ];
}

async function snap(page: Page, name: string): Promise<void> {
  // Park the pointer outside the page so hover tooltips from the last click never get captured.
  await page.mouse.move(-1, -1);
  await page.waitForTimeout(250);
  await expect(page).toHaveScreenshot(`${name}.png`, {
    animations: "disabled",
    caret: "hide",
    // CSS pixels, so baselines do not depend on the capturing machine's display scaling.
    scale: "css",
    mask: volatile(page),
    maxDiffPixelRatio: 0.01,
  });
}

for (const zoom of ZOOMS) {
  const label = `${Math.round(zoom * 100)}`;

  test(`visual regression @ ${label}%`, async () => {
    test.setTimeout(180_000);

    // ---- Welcome / empty (no workspace) ----
    {
      const { app, close } = await launchApp([], await createTempUserDataDir());
      try {
        const page = await app.firstWindow();
        await setZoom(page, zoom);
        await expect(page.getByText("Build together — people and agents, one project")).toBeVisible();
        await expect(page.getByText("You have no recent folders", { exact: false })).toBeVisible();
        await snap(page, `welcome-${label}`);
      } finally {
        await close();
      }
    }

    // ---- Workspace surfaces ----
    const userDataDir = await createTempUserDataDir();
    const projectDir = await buildProject();
    await seedWorkspaceInDb(userDataDir, { localPath: projectDir, workspaceName: "orders", gitRoot: null });
    const { app, close } = await launchApp([], userDataDir);
    try {
      const page = await app.firstWindow();
      await setZoom(page, zoom);

      // Loading resolves to the project view.
      await expect(page.getByTestId("explorer-workspace-name")).toBeVisible();
      await expect(page.getByRole("button", { name: "README.md" })).toBeVisible();
      await snap(page, `project-${label}`);

      // Code: open a file.
      await page.getByRole("button", { name: /^src$/ }).click();
      await page.getByRole("button", { name: "orders.ts" }).click();
      await expect(page.locator(".view-lines")).toContainText("OrderResponse");
      await snap(page, `code-${label}`);

      // Agent panel (idle, empty timeline).
      await page.getByTestId("sidebar-tab-agents").click();
      await expect(page.locator("#agent-panel")).toBeVisible();
      await expect(page.locator("#agent-timeline")).toContainText(/No agent activity/i);
      await snap(page, `agent-${label}`);

      // Task + approval: the run pauses on a high-risk write.
      await page.locator("#agent-task-title").fill("Create audited-output.txt");
      await page.locator("#agent-start-btn").click();
      await expect(page.locator("#agent-approval-card")).toBeVisible({ timeout: 15_000 });
      // The card first shows the tool's own risk and then the approval request's (risk class,
      // integrity fingerprint, expiry): snap the settled card, not whichever came first.
      await expect(page.locator("#approval-param-hash")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator("#approval-risk-badge")).toHaveText(/High/);
      await snap(page, `approval-${label}`);

      // Task / activity: approve and let the run finish.
      await page.locator("#agent-approve-btn").click();
      await expect(page.getByTestId("agent-run-status")).toHaveAttribute("data-status", /completed|failed/, { timeout: 30_000 });
      await snap(page, `task-${label}`);
      // The bottom panel is closed in a fresh layout (as on the website): open it for its views.
      await openBottomPanel(page);
      // Let the panel finish sliding in before a tab is clicked (clicking scrolls the tab strip,
      // which is narrow at 150 and 200%): the strip then always ends in the same place.
      await page.waitForTimeout(600);
      await page.getByTestId("bottom-tab-timeline").click();
      await snap(page, `activity-${label}`);

      // Verification.
      await page.getByTestId("bottom-tab-verification").click();
      await expect(page.getByTestId("verification-state-view")).toBeVisible();
      await snap(page, `verification-${label}`);

      // Git (non-repo empty state).
      await page.getByTestId("sidebar-tab-git").click();
      await expect(page.getByTestId("git-panel")).toBeVisible();
      await snap(page, `git-${label}`);

      // Conflict center.
      await page.getByTestId("sidebar-tab-coordination").click();
      await expect(page.locator("#conflict-center")).toBeVisible();
      await snap(page, `conflict-${label}`);

      // Project Brain (empty state).
      await page.getByTestId("sidebar-tab-brain").click();
      await snap(page, `brain-${label}`);

      // Empty: problems before any diagnostics.
      await openSidebarView(page, "problems");
      await snap(page, `empty-${label}`);

      // Settings: model dialog.
      await page.getByTestId("model-picker").click();
      await page.getByTestId("model-picker-manage").click();
      await expect(page.getByTestId("model-settings-dialog")).toBeVisible();
      await snap(page, `settings-${label}`);
      await page.keyboard.press("Escape");

      // Error: Claude selected without a key -> start is rejected with an actionable message.
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (window as unknown as { conflux: any }).conflux.model.updateSettings({ provider: "anthropic" });
      });
      await page.locator("#agent-task-title").fill("Summarize the README");
      await page.locator("#agent-start-btn").click();
      await expect(page.locator("#agent-panel [role='alert']")).toContainText(/API key/i, { timeout: 10_000 });
      await snap(page, `error-${label}`);
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (window as unknown as { conflux: any }).conflux.model.updateSettings({ provider: "mock" });
      });

      // Offline.
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await (window as unknown as { conflux: any }).conflux.offline.setSimulatedStatus({ connectivity: "offline" });
      });
      await page.locator("#offline-status-indicator").click();
      await expect(page.getByTestId("offline-recovery-modal")).toBeVisible();
      await snap(page, `offline-${label}`);
      await page.keyboard.press("Escape");

      // Shared projects (signed out) and the account dialog.
      await page.getByTestId("sidebar-tab-shared").click();
      await expect(page.getByTestId("shared-signin-btn")).toBeVisible();
      await snap(page, `shared-${label}`);
      await page.getByTestId("shared-signin-btn").click();
      await expect(page.getByTestId("account-dialog")).toBeVisible();
      await snap(page, `account-${label}`);
      await page.keyboard.press("Escape");
    } finally {
      await close();
    }
  });
}
