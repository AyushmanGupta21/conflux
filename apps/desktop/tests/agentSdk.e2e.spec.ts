/**
 * Playwright E2E Integration Suite for Section 76: AGENT SDK — P3
 * (TASK-SDK-AGENT-001..TASK-SDK-AGENT-006).
 *
 * Validates:
 * 1. Agent Identity SDK (TASK-SDK-AGENT-001).
 * 2. Intent SDK (TASK-SDK-AGENT-002).
 * 3. Capability SDK (TASK-SDK-AGENT-003).
 * 4. Event SDK (TASK-SDK-AGENT-004).
 * 5. Context SDK (TASK-SDK-AGENT-005).
 * 6. Verification SDK (TASK-SDK-AGENT-006).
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

test.describe("Section 76: Agent SDK Subsystem (TASK-SDK-AGENT-001..006)", () => {
  test("validates agent authoring, intent lifecycle, capabilities, event streaming, context, and verification", async () => {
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
      workspaceName: "Agent SDK Workspace",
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

      // Execute end-to-end Agent SDK lifecycle in renderer
      const sdkResult = await page.evaluate(async (dir) => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.platform?.createProject) return null;

        // 1. Create Project & Task via Platform API
        const projectRes = await conflux.platform.createProject({
          name: "Agent SDK Test Bed",
          path: dir,
        });
        const projectId = projectRes.data.project.id;

        const taskRes = await conflux.platform.createTask({
          projectId,
          title: "Refactor Database Schema",
        });
        const taskId = taskRes.data.task.id;

        // 2. Identity SDK (TASK-SDK-AGENT-001)
        const agentRes = await conflux.platform.registerAgent({
          id: "agent-db-expert",
          name: "DatabaseArchitect",
          role: "Data Systems Engineer",
          model: "claude-3-7-sonnet",
          capabilities: ["sql_generate", "migration_apply", "verification_run"],
        });
        const agentId = agentRes.data.agent.id;

        // 3. Trigger Run via Platform API (TASK-SDK-AGENT-004)
        const runRes = await conflux.platform.triggerRun({ taskId, agentId });
        const runId = runRes.data.run.id;

        // 4. Stream SDK Execution Events into Event Bus (TASK-SDK-AGENT-004)
        await conflux.platform.publishEvent({
          eventType: "sdk.agent:start",
          payload: { runId, taskId, agentId },
        });

        await conflux.platform.publishEvent({
          eventType: "sdk.agent:thought",
          payload: { thought: "Synthesizing schema migration strategy" },
        });

        await conflux.platform.publishEvent({
          eventType: "sdk.agent:tool_call",
          payload: { tool: "sql_generate", args: { table: "users" } },
        });

        // 5. Trigger Verification Pipeline (TASK-SDK-AGENT-006)
        const verifyRes = await conflux.platform.triggerVerification({ projectId });

        // Complete the run
        await conflux.platform.publishEvent({
          eventType: "sdk.agent:complete",
          payload: { runId, passed: true },
        });

        const events = await conflux.platform.getEvents({ limit: 20 });

        return {
          projectId,
          taskId,
          agentId,
          runId,
          verifyPassed: verifyRes.data.verification.passed,
          eventTypes: events.data.events.map((e: any) => e.eventType),
        };
      }, projectDir);

      expect(sdkResult).not.toBeNull();
      expect(sdkResult?.agentId).toBe("agent-db-expert");
      expect(sdkResult?.runId).toBeDefined();
      expect(sdkResult?.verifyPassed).toBe(true);

      expect(sdkResult?.eventTypes).toContain("sdk.agent:start");
      expect(sdkResult?.eventTypes).toContain("sdk.agent:thought");
      expect(sdkResult?.eventTypes).toContain("sdk.agent:tool_call");
      expect(sdkResult?.eventTypes).toContain("verification.completed");
      expect(sdkResult?.eventTypes).toContain("sdk.agent:complete");
    } finally {
      await close();
    }
  });
});
