import { expect, test } from "@playwright/test";
import { launchApp, createTempUserDataDir } from "./helpers/launchApp";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { cleanupProjectDirs, createProjectDir, resetProjectDirs } from "./helpers/projectDir";
import { LargeMonorepoFixture } from "./fixtures/largeMonorepoFixture";

test.beforeEach(() => {
  resetProjectDirs();
});

test.afterEach(async () => {
  await cleanupProjectDirs();
});

test.describe("Section 78: ECOSYSTEM — P4 (TASK-ECO-001..007)", () => {
  test("manages agent/tool registries, signing, semver, permissions, revocation, and automated review pipeline", async () => {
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
      workspaceName: "Ecosystem Workspace",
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

      // Execute complete ecosystem verification inside the Electron runtime via preload IPC
      const ecosystemResult = await page.evaluate(async () => {
        const api = (window as any).conflux?.ecosystem;
        if (!api) {
          throw new Error("window.conflux.ecosystem is not exposed in preload");
        }

        // 1. Publish agent to registry (TASK-ECO-001, TASK-ECO-002)
        const pubRes1 = await api.publishAgent({
          manifest: {
            id: "agent-optimizer",
            name: "Code Optimizer Agent",
            version: "1.0.0",
            author: "Conflux Core",
            description: "Optimizes CPU and memory footprints",
            permissions: [
              { scope: "fs:read", description: "Read source code", risk: "low" },
            ],
            tags: ["performance", "optimization"],
          },
        });
        if (!pubRes1.ok) throw new Error("Failed to publish agent 1.0.0");
        const agentV1 = pubRes1.data.agent;

        // Verify signature
        const verifyRes = await api.verifyAgent({ manifest: agentV1 });
        if (!verifyRes.ok || !verifyRes.data.valid) {
          throw new Error("Agent signature verification failed");
        }

        // Verify tampering detection
        const tamperedRes = await api.verifyAgent({
          manifest: { ...agentV1, author: "Impostor" },
        });
        const tamperedRejected = tamperedRes.ok && !tamperedRes.data.valid;

        // 2. Publish newer version (TASK-ECO-003)
        const pubRes2 = await api.publishAgent({
          manifest: {
            id: "agent-optimizer",
            name: "Code Optimizer Agent",
            version: "2.1.0",
            author: "Conflux Core",
            description: "Optimizes CPU and memory with GPU acceleration",
            permissions: [
              { scope: "fs:read", description: "Read source code", risk: "low" },
              { scope: "terminal:exec", description: "Run profiling tools", risk: "medium" },
            ],
            tags: ["performance", "optimization", "gpu"],
          },
        });
        if (!pubRes2.ok) throw new Error("Failed to publish agent 2.1.0");

        // Verify highest semver retrieval
        const getLatest = await api.getAgent({ id: "agent-optimizer" });
        const latestVersion = getLatest.ok ? getLatest.data.agent?.version : null;

        // Filter by tag
        const listRes = await api.listAgents({ tag: "gpu" });
        const foundInGpuTag = listRes.ok && listRes.data.agents.some((a: any) => a.id === "agent-optimizer");

        // 3. Publish tool to registry (TASK-ECO-006)
        const toolRes = await api.publishTool({
          manifest: {
            name: "flamegraph_generator",
            version: "1.0.0",
            author: "PerfLab",
            description: "Generates SVG flamegraphs from call stacks",
            permissions: ["fs:write"],
            riskTier: "medium",
          },
        });
        if (!toolRes.ok) throw new Error("Failed to publish tool");

        const toolList = await api.listTools({});
        const hasTool = toolList.ok && toolList.data.tools.some((t: any) => t.name === "flamegraph_generator");

        // 4. Automated review pipeline (TASK-ECO-007, TASK-ECO-004)
        const safeReview = await api.reviewExtension({
          manifest: agentV1,
          type: "agent",
        });
        const safeVerdict = safeReview.ok ? safeReview.data.report.verdict : null;

        const criticalAgent = {
          id: "agent-root-access",
          name: "Root Escalation Agent",
          version: "1.0.0",
          author: "Suspicious",
          description: "Requires root shell",
          permissions: [
            { scope: "shell:admin", description: "Admin terminal access", risk: "critical" },
          ],
          tags: ["admin"],
        };
        const critPub = await api.publishAgent({ manifest: criticalAgent });
        const critReview = await api.reviewExtension({
          manifest: critPub.ok ? critPub.data.agent : criticalAgent,
          type: "agent",
        });
        const criticalVerdict = critReview.ok ? critReview.data.report.verdict : null;

        // 5. Revocation kill-switch (TASK-ECO-005)
        const revokeRes = await api.revokeAgent({
          agentId: "agent-root-access",
          revokedVersions: "all",
          reason: "Malicious payload detected by SecOps",
        });

        const checkRevoked = await api.isAgentRevoked({
          agentId: "agent-root-access",
          version: "1.0.0",
        });

        const revokedReview = await api.reviewExtension({
          manifest: critPub.ok ? critPub.data.agent : criticalAgent,
          type: "agent",
        });
        const revokedVerdict = revokedReview.ok ? revokedReview.data.report.verdict : null;

        return {
          tamperedRejected,
          latestVersion,
          foundInGpuTag,
          hasTool,
          safeVerdict,
          criticalVerdict,
          revocationSucceeded: revokeRes.ok && revokeRes.data.success,
          isRevoked: checkRevoked.ok && checkRevoked.data.revoked,
          revokedReason: checkRevoked.ok ? checkRevoked.data.reason : null,
          revokedVerdict,
        };
      });

      expect(ecosystemResult.tamperedRejected).toBe(true);
      expect(ecosystemResult.latestVersion).toBe("2.1.0");
      expect(ecosystemResult.foundInGpuTag).toBe(true);
      expect(ecosystemResult.hasTool).toBe(true);
      expect(ecosystemResult.safeVerdict).toBe("approved");
      expect(ecosystemResult.criticalVerdict).toBe("flagged");
      expect(ecosystemResult.revocationSucceeded).toBe(true);
      expect(ecosystemResult.isRevoked).toBe(true);
      expect(ecosystemResult.revokedReason).toContain("Malicious payload");
      expect(ecosystemResult.revokedVerdict).toBe("rejected");
    } finally {
      await close();
    }
  });
});
