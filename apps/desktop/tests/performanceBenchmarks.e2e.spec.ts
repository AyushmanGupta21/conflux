/**
 * Playwright E2E Integration Suite for Section 66: PERFORMANCE — P1
 * (TASK-PERF-001..TASK-PERF-009).
 *
 * Tests:
 * 1. Open Observability Panel via sidebar tab ([data-testid="sidebar-tab-observability"]).
 * 2. Navigate to Performance & Benchmarks subtab ([data-testid="obs-tab-performance"]).
 * 3. Verify the Performance Benchmark Dashboard view is visible.
 * 4. Verify all 9 benchmark cards are rendered (TASK-PERF-001 through TASK-PERF-009).
 * 5. Run the performance benchmark suite via UI trigger ([data-testid="perf-run-all-btn"]).
 * 6. Verify benchmark execution completes, KPI summary displays "All passed", and status badges show "Passed".
 * 7. Validate Command Palette navigation via perf.showBenchmarks.
 */

import { test, expect } from "@playwright/test";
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

test.describe("Section 66: Performance Benchmarks & Soak Test Suite (TASK-PERF-001..009)", () => {
  test("views performance dashboard, executes full benchmark suite, verifies 9/9 benchmarks pass, and uses command palette", async () => {
    // The Rust core runs real benchmarks (10,000-file fixture, disk I/O, search crawl), not
    // simulated timings: the full suite needs well over a minute on a debug build.
    test.setTimeout(240_000);
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    // 1. Seed workspace
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Performance Benchmark Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");

      // 2. Open Observability Panel via sidebar tab
      await openSidebarView(page, "integrations");
      const obsSidebarBtn = page.locator('[data-testid="sidebar-tab-observability"]');
      await expect(obsSidebarBtn).toBeVisible({ timeout: 10000 });
      await obsSidebarBtn.click();

      // Verify ObservabilityPanel renders
      const obsPanel = page.locator('[data-testid="observability-panel"]');
      await expect(obsPanel).toBeVisible({ timeout: 5000 });

      // 3. Switch to Performance tab
      const perfTabBtn = page.locator('[data-testid="obs-tab-performance"]');
      await expect(perfTabBtn).toBeVisible();
      await perfTabBtn.click();

      // Verify Performance Benchmark view container
      const perfView = page.locator('[data-testid="performance-benchmark-view"]');
      await expect(perfView).toBeVisible({ timeout: 5000 });
      await expect(perfView).toContainText("Automated Performance & Soak Test Suite");

      // 4. Verify all 9 benchmark cards are present in the DOM
      const expectedTasks = [
        "TASK-PERF-001", // Startup benchmark
        "TASK-PERF-002", // Workspace open benchmark
        "TASK-PERF-003", // Large tree benchmark
        "TASK-PERF-004", // Monaco benchmark
        "TASK-PERF-005", // xterm benchmark
        "TASK-PERF-006", // Agent event throughput benchmark
        "TASK-PERF-007", // WebSocket event benchmark
        "TASK-PERF-008", // Memory soak test
        "TASK-PERF-009", // 8-hour desktop session test
      ];

      for (const taskId of expectedTasks) {
        const card = page.locator(`[data-testid="perf-card-${taskId}"]`);
        await expect(card).toBeVisible();
        // Internal task IDs stay in data-testid only; the card shows the benchmark and its target.
        await expect(card).toContainText("Target");
      }

      // 5. Click "Run All Benchmarks" button
      const runAllBtn = page.locator('[data-testid="perf-run-all-btn"]');
      await expect(runAllBtn).toBeVisible();
      await runAllBtn.click();

      // Wait for benchmarks to finish (button returns to idle state)
      await expect(runAllBtn).toContainText("Run All Benchmarks", { timeout: 180_000 });

      // 6. Verify KPI summary banner renders with "All passed"
      const summaryCard = page.locator('[data-testid="perf-summary-card"]');
      await expect(summaryCard).toBeVisible({ timeout: 5000 });
      await expect(summaryCard).toContainText("All passed");
      await expect(summaryCard).toContainText("9 / 9");

      // 7. Verify status badges on key cards show "Passed"
      for (const taskId of expectedTasks) {
        const statusBadge = page.locator(`[data-testid="perf-status-${taskId}"]`);
        await expect(statusBadge).toHaveText("Passed");
      }

      // 8. Command Palette integration: perf.showBenchmarks
      // Switch to Incidents tab first
      const incidentsTabBtn = page.locator('[data-testid="obs-tab-incidents"]');
      if (await incidentsTabBtn.isVisible()) {
        await incidentsTabBtn.click();
      }
      await expect(perfView).not.toBeVisible();

      // Open Command Palette using Ctrl+Shift+P
      await page.keyboard.press("Control+Shift+P");
      const quickOpenInput = page.locator("#quick-open-input");
      await expect(quickOpenInput).toBeVisible({ timeout: 5000 });
      await quickOpenInput.fill(">Show Benchmarks");

      const perfCommand = page.locator('[data-testid="command-perf.showBenchmarks"]');
      await expect(perfCommand).toBeVisible({ timeout: 5000 });
      await perfCommand.click();

      // Verify Performance view is visible again
      await expect(perfView).toBeVisible({ timeout: 5000 });
      await expect(summaryCard).toBeVisible();
    } finally {
      await close();
    }
  });
});
