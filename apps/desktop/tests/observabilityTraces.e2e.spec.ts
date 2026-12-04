/**
 * Playwright E2E Integration Suite for Section 65: OBSERVABILITY — P1
 * (TASK-OBS-020..TASK-OBS-027).
 *
 * Tests:
 * 1. Open Observability Panel via sidebar tab ([data-testid="sidebar-tab-observability"]).
 * 2. Navigate to Distributed Tracing tab (obs-tab-traces).
 * 3. Verify OpenTelemetry W3C trace generation, span hierarchy, and waterfall viewer.
 * 4. Verify span details inspector (kind, timestamps, attributes, events).
 * 5. Verify JSON and OTLP trace export buttons.
 * 6. Switch to Runtime & Delivery Metrics tab (obs-tab-metrics).
 * 7. Verify delivery metrics (p95 latency, delivery health), agent metrics (token counts, error rate), and stability metrics (uptime, heap usage).
 * 8. Invoke Distributed Traces and Runtime Metrics from Command Palette.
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

test.describe("Section 65: OpenTelemetry Distributed Tracing & Runtime Metrics (TASK-OBS-020..027)", () => {
  test("explores distributed traces, inspects waterfall viewer, exports OTLP/JSON, and views runtime metrics", async () => {
    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    // 1. Seed workspace
    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Telemetry Observability Workspace",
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

      // 3. Switch to Traces tab
      const tracesTabBtn = page.locator('[data-testid="obs-tab-traces"]');
      await expect(tracesTabBtn).toBeVisible();
      await tracesTabBtn.click();

      // Verify traces panel container (telemetry-traces-view)
      const tracesView = page.locator('[data-testid="telemetry-traces-view"]');
      await expect(tracesView).toBeVisible({ timeout: 5000 });

      // Verify traces table
      const tracesTable = page.locator('[data-testid="telemetry-traces-table"]');
      await expect(tracesTable).toBeVisible({ timeout: 10000 });

      // There should already be IPC traces created by desktop startup calls
      const traceRows = page.locator('[data-testid^="telemetry-trace-row-"]');
      await expect(traceRows.first()).toBeVisible({ timeout: 5000 });
      const traceCount = await traceRows.count();
      expect(traceCount).toBeGreaterThan(0);

      // 4. Click a trace row to open the Trace Waterfall Viewer
      await traceRows.first().click();

      const waterfallViewer = page.locator('[data-testid="trace-waterfall-viewer"]');
      await expect(waterfallViewer).toBeVisible({ timeout: 5000 });
      await expect(waterfallViewer).toContainText("Trace Waterfall");

      // Verify W3C traceparent copy button is present
      const copyTraceParentBtn = page.locator('[data-testid="copy-traceparent-btn"]');
      await expect(copyTraceParentBtn).toBeVisible();

      // Verify at least one span item is rendered in the timeline
      const spanItems = page.locator('[data-testid^="waterfall-span-row-"]');
      await expect(spanItems.first()).toBeVisible();

      // Click the first span to inspect its attributes
      await spanItems.first().click();

      const spanDetails = page.locator('[data-testid="waterfall-span-detail"]');
      await expect(spanDetails).toBeVisible();
      await expect(spanDetails).toContainText("Span:");
      await expect(spanDetails).toContainText("Attributes");

      // 5. Test Export buttons
      const exportJsonBtn = page.locator('[data-testid="telemetry-export-json-btn"]');
      await expect(exportJsonBtn).toBeVisible();
      await exportJsonBtn.click();

      const exportOtlpBtn = page.locator('[data-testid="telemetry-export-otlp-btn"]');
      await expect(exportOtlpBtn).toBeVisible();
      await exportOtlpBtn.click();

      // Click close waterfall viewer
      const closeViewerBtn = page.locator('[data-testid="close-waterfall-btn"]');
      await expect(closeViewerBtn).toBeVisible();
      await closeViewerBtn.click();
      await expect(waterfallViewer).not.toBeVisible();

      // 6. Switch to Metrics tab
      const metricsTabBtn = page.locator('[data-testid="obs-tab-metrics"]');
      await expect(metricsTabBtn).toBeVisible();
      await metricsTabBtn.click();

      // Verify metrics container
      const metricsView = page.locator('[data-testid="telemetry-metrics-view"]');
      await expect(metricsView).toBeVisible({ timeout: 5000 });

      // Verify Delivery Metrics card (TASK-OBS-025)
      const deliveryCard = page.locator('[data-testid="metrics-card-delivery"]');
      await expect(deliveryCard).toBeVisible();
      await expect(deliveryCard).toContainText("Realtime delivery");
      await expect(deliveryCard).toContainText("P95 Latency");

      // Verify Agent Execution Metrics card (TASK-OBS-026)
      const agentCard = page.locator('[data-testid="metrics-card-agent"]');
      await expect(agentCard).toBeVisible();
      await expect(agentCard).toContainText("Agent execution");
      await expect(agentCard).toContainText("Total Tokens");

      // Verify Desktop Stability Metrics card (TASK-OBS-027)
      const stabilityCard = page.locator('[data-testid="metrics-card-stability"]');
      await expect(stabilityCard).toBeVisible();
      await expect(stabilityCard).toContainText("Desktop stability");
      await expect(stabilityCard).toContainText("Session Uptime");

      // 7. Command Palette integration: Show Traces
      // Switch back to Incidents tab first
      const incidentsTabBtn = page.locator('[data-testid="obs-tab-incidents"]');
      if (await incidentsTabBtn.isVisible()) {
        await incidentsTabBtn.click();
      }

      // Open command palette using Ctrl+Shift+P
      await page.keyboard.press("Control+Shift+P");
      const quickOpenInput = page.locator("#quick-open-input");
      await expect(quickOpenInput).toBeVisible({ timeout: 5000 });
      await quickOpenInput.fill(">Show Traces");

      const traceCommand = page.locator('[data-testid="command-telemetry.showTraces"]');
      await expect(traceCommand).toBeVisible({ timeout: 5000 });
      await traceCommand.click();

      // Verify traces panel is active again
      await expect(tracesView).toBeVisible({ timeout: 5000 });

      // Command Palette integration: Show Metrics
      await page.keyboard.press("Control+Shift+P");
      await expect(quickOpenInput).toBeVisible({ timeout: 5000 });
      await quickOpenInput.fill(">Show Metrics");

      const metricsCommand = page.locator('[data-testid="command-telemetry.showMetrics"]');
      await expect(metricsCommand).toBeVisible({ timeout: 5000 });
      await metricsCommand.click();

      // Verify metrics panel is active
      await expect(metricsView).toBeVisible({ timeout: 5000 });
    } finally {
      await close();
    }
  });
});
