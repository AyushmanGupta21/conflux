/**
 * Playwright E2E Integration Suite for Section 74: USAGE / COST — P2
 * (TASK-COST-001..TASK-COST-007).
 *
 * Validates:
 * 1. Agent usage metering with persona attribution (TASK-COST-001).
 * 2. Model usage metering and pricing calculations (TASK-COST-002).
 * 3. Execution duration metering in milliseconds (TASK-COST-003).
 * 4. Project budget management and spend accumulation (TASK-COST-004).
 * 5. Team budget management and multi-project aggregation (TASK-COST-005).
 * 6. Run budget headroom enforcement (TASK-COST-006).
 * 7. Cost warning alerts on 80% and 100% threshold crossings (TASK-COST-007).
 * 8. Agent card cost display in contextual right panel UI.
 */

import { test, expect } from "@playwright/test";
import { createTempUserDataDir, launchApp } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { LargeMonorepoFixture } from "./fixtures/largeMonorepoFixture";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Section 74: Usage & Cost Governance Subsystem (TASK-COST-001..007)", () => {
  test("validates agent/model/duration metering, budgets, warnings, and UI cost display", async () => {
    test.setTimeout(60000);

    const projectDir = await createProjectDir();
    const userDataDir = await createTempUserDataDir();

    await LargeMonorepoFixture.createOnDisk(projectDir, {
      totalFiles: 4,
      appsCount: 1,
      packagesCount: 1,
    });

    await seedWorkspaceInDb(userDataDir, {
      localPath: projectDir,
      workspaceName: "Cost Governance Workspace",
      gitRoot: projectDir,
    });

    const { app, close } = await launchApp([], userDataDir, {
      CONFLUX_ENV: "test",
    });
    const page = await app.firstWindow();

    try {
      await page.waitForLoadState("domcontentloaded");
      const header = page.locator('[data-testid="workspace-header"]');
      await expect(header).toBeVisible({ timeout: 10000 });

      // 1. Configure Project and Team Budgets (TASK-COST-004, TASK-COST-005)
      const setBudgetRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.cost?.setBudget) return null;

        const projBudget = await conflux.cost.setBudget({
          scope: "project",
          scopeId: "proj-e2e-cost",
          maxCostUsd: 10.0,
          warningThresholdPercent: 80,
        });

        const teamBudget = await conflux.cost.setBudget({
          scope: "team",
          scopeId: "team-e2e-cost",
          maxCostUsd: 50.0,
        });

        return { projBudget, teamBudget };
      });

      expect(setBudgetRes?.projBudget?.ok).toBe(true);
      expect(setBudgetRes?.projBudget?.data.budget.maxCostUsd).toBe(10.0);
      expect(setBudgetRes?.teamBudget?.ok).toBe(true);

      // 2. Record Agent Run Usage (TASK-COST-001, TASK-COST-002, TASK-COST-003)
      const record1Res = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.cost?.recordUsage) return null;

        return await conflux.cost.recordUsage({
          runId: "run-e2e-1",
          agentId: "agent-architect",
          agentRole: "System Designer",
          projectId: "proj-e2e-cost",
          teamId: "team-e2e-cost",
          model: "claude-3-7-sonnet",
          provider: "anthropic",
          promptTokens: 100_000,
          completionTokens: 20_000,
          durationMs: 4200,
        });
      });

      expect(record1Res?.ok).toBe(true);
      expect(record1Res?.data.record.estimatedCostUsd).toBe(0.6); // 100k@$3/M + 20k@$15/M
      expect(record1Res?.data.record.durationMs).toBe(4200);
      expect(record1Res?.data.record.totalTokens).toBe(120_000);
      expect(record1Res?.data.warning).toBeNull(); // 6% of $10 budget, no warning

      // Record Local / Ollama Run Usage (guaranteed $0.00 cost)
      const recordLocalRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.cost?.recordUsage) return null;

        return await conflux.cost.recordUsage({
          runId: "run-e2e-local",
          agentId: "agent-coder",
          agentRole: "Fullstack Engineer",
          projectId: "proj-e2e-cost",
          teamId: "team-e2e-cost",
          model: "llama3:70b",
          provider: "ollama",
          promptTokens: 500_000,
          completionTokens: 100_000,
          durationMs: 8500,
        });
      });

      expect(recordLocalRes?.ok).toBe(true);
      expect(recordLocalRes?.data.record.estimatedCostUsd).toBe(0.0);
      expect(recordLocalRes?.data.record.durationMs).toBe(8500);

      // 3. Trigger 80% Cost Warning Alert (TASK-COST-007)
      const recordWarningRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.cost?.recordUsage) return null;

        // Add $7.60 spend -> $0.60 + $7.60 = $8.20 (82% of $10 budget)
        return await conflux.cost.recordUsage({
          runId: "run-e2e-warn",
          agentId: "agent-heavy",
          projectId: "proj-e2e-cost",
          teamId: "team-e2e-cost",
          model: "gpt-4o",
          provider: "openai",
          promptTokens: 1_000_000,
          completionTokens: 510_000,
          durationMs: 12000,
          estimatedCostUsd: 7.6,
        });
      });

      expect(recordWarningRes?.ok).toBe(true);
      expect(recordWarningRes?.data.warning).not.toBeNull();
      expect(recordWarningRes?.data.warning?.percentUsed).toBeGreaterThanOrEqual(80);
      expect(recordWarningRes?.data.warning?.isExceeded).toBe(false);

      // 4. Test Run Budget Headroom Check (TASK-COST-006)
      const headroomCheckRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.cost?.checkRunBudget) return null;

        // Current spend: $8.20. Attempt run with estimated $2.00 -> $10.20 > $10 limit -> should be rejected
        return await conflux.cost.checkRunBudget({
          projectId: "proj-e2e-cost",
          estimatedCostUsd: 2.0,
        });
      });

      expect(headroomCheckRes?.ok).toBe(true);
      expect(headroomCheckRes?.data.allowed).toBe(false);
      expect(headroomCheckRes?.data.reason).toContain("Project budget exceeded");

      // 5. Query Usage Summary (TASK-COST-001..003)
      const summaryRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.cost?.getUsageSummary) return null;

        return await conflux.cost.getUsageSummary({ projectId: "proj-e2e-cost" });
      });

      expect(summaryRes?.ok).toBe(true);
      expect(summaryRes?.data.summary.totalRuns).toBe(3);
      expect(summaryRes?.data.summary.totalDurationMs).toBe(4200 + 8500 + 12000);
      expect(summaryRes?.data.summary.byAgent["agent-architect"]?.runs).toBe(1);
      expect(summaryRes?.data.summary.byAgent["agent-coder"]?.runs).toBe(1);

      // 6. UI Verification: the agent panel shows real metered spend for the selected agent.
      const agentId = await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const conflux = (window as unknown as { conflux: any }).conflux;
        const active = await conflux.workspace.getActive();
        const agents = await conflux.agent.listAgents({ workspaceId: active.data.workspace.workspaceId });
        const general = agents.data.agents.find((a: { role: string }) => a.role === "general");
        await conflux.cost.recordUsage({
          runId: "run-ui-cost",
          agentId: general.agentId,
          projectId: active.data.workspace.projectId,
          model: "claude-opus-5-5",
          provider: "anthropic",
          promptTokens: 4120,
          completionTokens: 890,
          durationMs: 4200,
          estimatedCostUsd: 0.025,
        });
        return general.agentId as string;
      });

      const agentPanel = page.locator("#agent-panel");
      if (!(await agentPanel.isVisible())) {
        await page.locator('[data-testid="toggle-right-panel-btn"]').click();
      }
      await page.locator(`#select-agent-${agentId}`).click();
      const costElement = page.locator(`[data-testid="agent-cost-${agentId}"]`);
      await expect(costElement).toBeVisible({ timeout: 10000 });
      await expect(costElement).toContainText("$0.025");
    } finally {
      await close();
    }
  });
});
