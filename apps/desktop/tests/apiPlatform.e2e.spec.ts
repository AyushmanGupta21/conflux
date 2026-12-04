/**
 * Playwright E2E Integration Suite for Section 75: API PLATFORM — PHASE 10
 * (TASK-PLATFORM-001..TASK-PLATFORM-007).
 *
 * Validates:
 * 1. Public Project API (TASK-PLATFORM-001).
 * 2. Public Task API (TASK-PLATFORM-002).
 * 3. Agent API & Discovery (TASK-PLATFORM-003).
 * 4. Run Execution Lifecycle (TASK-PLATFORM-004).
 * 5. Event API & Telemetry (TASK-PLATFORM-005).
 * 6. Verification Pipeline API (TASK-PLATFORM-006).
 * 7. Integration API (API Keys & Webhooks) (TASK-PLATFORM-007).
 */

import { test, expect } from "@playwright/test";
import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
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

test.describe("Section 75: API Platform Subsystem (TASK-PLATFORM-001..007)", () => {
  test("validates public APIs for projects, tasks, agents, runs, events, verification, and integrations", async () => {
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
      workspaceName: "API Platform Workspace",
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

      // 1. Public Project API (TASK-PLATFORM-001)
      const projectRes = await page.evaluate(async (dir) => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.platform?.createProject) return null;

        const created = await conflux.platform.createProject({
          name: "Microservices Platform",
          path: dir,
          description: "Distributed agent system",
        });

        const list = await conflux.platform.listProjects({});
        const fetched = await conflux.platform.getProject({ id: created.data.project.id });

        return { created, list, fetched };
      }, projectDir);

      expect(projectRes?.created.ok).toBe(true);
      const projectId = projectRes?.created.data.project.id;
      expect(projectId).toBeDefined();
      expect(projectRes?.list.data.projects.length).toBeGreaterThanOrEqual(1);
      expect(projectRes?.fetched.data.project.name).toBe("Microservices Platform");

      // 2. Public Task API (TASK-PLATFORM-002)
      const taskRes = await page.evaluate(async (pid) => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.platform?.createTask) return null;

        const created = await conflux.platform.createTask({
          projectId: pid,
          title: "Implement Rate Limiting Middleware",
          description: "Protect upstream endpoints",
        });

        const updated = await conflux.platform.updateTask({
          id: created.data.task.id,
          status: "in_progress",
          assignedAgentId: "agent-architect",
        });

        const tasks = await conflux.platform.listTasks({ projectId: pid });

        return { created, updated, tasks };
      }, projectId);

      expect(taskRes?.created.ok).toBe(true);
      const taskId = taskRes?.created.data.task.id;
      expect(taskRes?.updated.data.task.status).toBe("in_progress");
      expect(taskRes?.updated.data.task.assignedAgentId).toBe("agent-architect");
      expect(taskRes?.tasks.data.tasks.some((t: any) => t.id === taskId)).toBe(true);

      // 3. Agent API (TASK-PLATFORM-003)
      const agentRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.platform?.listAgents) return null;

        const agentsList = await conflux.platform.listAgents({});
        const registered = await conflux.platform.registerAgent({
          name: "QAEngineer",
          role: "Test Automation",
          model: "claude-3-7-sonnet",
          capabilities: ["e2e_testing", "coverage_analysis"],
        });

        const fetched = await conflux.platform.getAgent({ id: registered.data.agent.id });

        return { agentsList, registered, fetched };
      });

      expect(agentRes?.agentsList.ok).toBe(true);
      expect(agentRes?.agentsList.data.agents.length).toBeGreaterThanOrEqual(2);
      expect(agentRes?.registered.ok).toBe(true);
      const customAgentId = agentRes?.registered.data.agent.id;
      expect(agentRes?.fetched.data.agent.capabilities).toContain("e2e_testing");

      // 4. Run API (TASK-PLATFORM-004)
      const runRes = await page.evaluate(async ({ tId, aId }) => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.platform?.triggerRun) return null;

        const triggered = await conflux.platform.triggerRun({ taskId: tId, agentId: aId });
        const runId = triggered.data.run.id;
        const fetched = await conflux.platform.getRun({ id: runId });
        const cancelled = await conflux.platform.cancelRun({ id: runId });
        const list = await conflux.platform.listRuns({ taskId: tId });

        return { triggered, fetched, cancelled, list };
      }, { tId: taskId, aId: customAgentId });

      expect(runRes?.triggered.ok).toBe(true);
      expect(runRes?.fetched.data.run.status).toBe("running");
      expect(runRes?.cancelled.data.run.status).toBe("cancelled");
      expect(runRes?.list.data.runs.length).toBeGreaterThanOrEqual(1);

      // 5. Event API (TASK-PLATFORM-005)
      const eventRes = await page.evaluate(async () => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.platform?.publishEvent) return null;

        const published = await conflux.platform.publishEvent({
          eventType: "custom.ci.build.started",
          payload: { commitSha: "abc1234", branch: "feature/api" },
        });

        const events = await conflux.platform.getEvents({
          eventType: "custom.ci.build.started",
        });

        return { published, events };
      });

      expect(eventRes?.published.ok).toBe(true);
      expect(eventRes?.events.data.events.length).toBeGreaterThanOrEqual(1);
      expect(eventRes?.events.data.events[0].payload.commitSha).toBe("abc1234");

      // 6. Verification API (TASK-PLATFORM-006)
      const verifyRes = await page.evaluate(async (pid) => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.platform?.triggerVerification) return null;

        const triggered = await conflux.platform.triggerVerification({ projectId: pid });
        const fetched = await conflux.platform.getVerification({
          verificationId: triggered.data.verification.verificationId,
        });

        return { triggered, fetched };
      }, projectId);

      expect(verifyRes?.triggered.ok).toBe(true);
      expect(verifyRes?.triggered.data.verification.passed).toBe(true);
      expect(verifyRes?.fetched.data.verification.projectId).toBe(projectId);

      // 7. Integration API: API Keys & Webhooks (TASK-PLATFORM-007)
      // Webhooks are really delivered (signed POST through the SSRF guard), so a local receiver
      // stands in for the monitoring endpoint (reachable via the debug-build loopback hook).
      const received: { headers: IncomingHttpHeaders; body: string }[] = [];
      const receiver = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk: Buffer) => (body += chunk.toString()));
        req.on("end", () => {
          received.push({ headers: req.headers, body });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end("{}");
        });
      });
      await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
      const webhookUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/alerts`;

      const integrationRes = await page.evaluate(async (url) => {
        const conflux = (window as unknown as { conflux: any }).conflux;
        if (!conflux?.platform?.createApiKey) return null;

        const keyRes = await conflux.platform.createApiKey({
          name: "GitHub Actions Deployer",
          scopes: ["projects:read", "runs:trigger"],
        });

        const keysList = await conflux.platform.listApiKeys({});
        const revokeRes = await conflux.platform.revokeApiKey({
          keyId: keyRes.data.apiKey.keyId,
        });

        const webhookRes = await conflux.platform.registerWebhook({
          url,
          events: ["task.created", "run.started"],
        });

        const webhooksList = await conflux.platform.listWebhooks({});
        const triggerWhRes = await conflux.platform.triggerWebhook({
          webhookId: webhookRes.data.webhook.webhookId,
          eventType: "task.created",
          payload: { message: "Task initialized" },
        });

        return { keyRes, keysList, revokeRes, webhookRes, webhooksList, triggerWhRes };
      }, webhookUrl);

      expect(integrationRes?.keyRes.ok).toBe(true);
      expect(integrationRes?.keyRes.data.rawToken.startsWith("cfx_live_")).toBe(true);
      expect(integrationRes?.keysList.data.apiKeys.length).toBeGreaterThanOrEqual(1);
      expect(integrationRes?.revokeRes.data.success).toBe(true);
      expect(integrationRes?.webhookRes.ok).toBe(true);
      expect(integrationRes?.webhooksList.data.webhooks.length).toBeGreaterThanOrEqual(1);
      expect(integrationRes?.triggerWhRes.data.delivered).toBe(true);
      expect(integrationRes?.triggerWhRes.data.statusCode).toBe(200);

      // The receiver got a signed delivery: HMAC-SHA256(secret, "<timestamp>.<body>").
      const delivery = received.find((r) => r.headers["x-conflux-event"] === "task.created" && r.body.includes("Task initialized"));
      expect(delivery).toBeDefined();
      const secret: string = integrationRes?.webhookRes.data.webhook.secret;
      const timestamp = String(delivery!.headers["x-conflux-timestamp"]);
      const expectedSignature = `sha256=${createHmac("sha256", secret).update(`${timestamp}.${delivery!.body}`).digest("hex")}`;
      expect(delivery!.headers["x-conflux-signature"]).toBe(expectedSignature);
      // Listings never reveal the secret again.
      expect(JSON.stringify(integrationRes?.webhooksList.data.webhooks)).not.toContain(secret);
      receiver.close();
    } finally {
      await close();
    }
  });
});
