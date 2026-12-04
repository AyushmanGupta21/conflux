import { test, expect } from "@playwright/test";
import {
  ElectronTestHarness,
  TempWorkspaceFixture,
  GitRepoFixture,
  FakeModelProvider,
  FakeGitProviderServer,
  MockWebSocketServer,
} from "./fixtures";
import { seedWorkspaceInDb } from "./helpers/seedWorkspace";
import { createTempUserDataDir } from "./helpers/launchApp";

test.describe("Section 79: TESTING FOUNDATION — P0 (TASK-QA-001..008)", () => {
  let harness: ElectronTestHarness | null = null;
  let workspace: TempWorkspaceFixture | null = null;
  let gitRepo: GitRepoFixture | null = null;
  let fakeGitServer: FakeGitProviderServer | null = null;
  let mockWsServer: MockWebSocketServer | null = null;

  test.afterEach(async () => {
    if (harness) {
      await harness.close();
      harness = null;
    }
    if (workspace) {
      await workspace.cleanup();
      workspace = null;
    }
    if (gitRepo) {
      await gitRepo.cleanup();
      gitRepo = null;
    }
    if (fakeGitServer) {
      await fakeGitServer.stop();
      fakeGitServer = null;
    }
    if (mockWsServer) {
      await mockWsServer.stop();
      mockWsServer = null;
    }
  });

  test("validates electron harness, temp workspace, git repo, fake model, fake git server, and mock websocket", async () => {
    test.setTimeout(60000);

    // 1. Setup temporary workspace & git fixture (TASK-QA-004, TASK-QA-005)
    gitRepo = await GitRepoFixture.create("e2e-git-ws-");
    await gitRepo.commit("Add initial application files", {
      "package.json": JSON.stringify({ name: "e2e-monorepo", private: true }, null, 2),
      "src/index.ts": "export const APP_NAME = 'Conflux Monorepo';\n",
    });

    const userDataDir = await createTempUserDataDir();
    await seedWorkspaceInDb(userDataDir, {
      localPath: gitRepo.path,
      workspaceName: "Testing Foundation Workspace",
      gitRoot: gitRepo.path,
    });

    // 2. Start Fake Git Provider & Mock WebSocket Server (TASK-QA-007, TASK-QA-008)
    fakeGitServer = new FakeGitProviderServer();
    const gitBaseUrl = await fakeGitServer.start();
    expect(gitBaseUrl).toBeDefined();

    mockWsServer = new MockWebSocketServer();
    const wsUrl = await mockWsServer.start();
    expect(wsUrl).toBeDefined();

    // 3. Launch via ElectronTestHarness (TASK-QA-003)
    harness = await ElectronTestHarness.launch({
      userDataDir,
      timeoutMs: 20000,
    });

    expect(harness.page).toBeDefined();
    expect(harness.userDataDir).toBe(userDataDir);

    // Verify UI is mounted and workspace header is visible
    const header = harness.page.locator('[data-testid="workspace-header"]');
    await expect(header).toBeVisible({ timeout: 10000 });

    // 4. Test FakeModelProvider streaming and tool calling (TASK-QA-006)
    const model = new FakeModelProvider({
      defaultResponse: "AI Agent response streaming token by token",
      tokensPerChunk: 2,
    });

    const chunks: string[] = [];
    for await (const chunk of model.streamCompletion("Explain workspace state")) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.join("")).toBe("AI Agent response streaming token by token");

    // 5a. The renderer's production CSP (connect-src: ipc only) forbids direct network
    //     connections: it must reach realtime services through the Rust core, never by
    //     opening its own WebSocket. The mock server must never see a renderer client.
    const rendererWs = await harness.page.evaluate(async (url) => {
      return new Promise<{ opened: boolean; error: boolean; cspViolation: string | null }>((resolve) => {
        let cspViolation: string | null = null;
        document.addEventListener("securitypolicyviolation", (e) => {
          cspViolation = e.violatedDirective;
        });
        let ws: WebSocket;
        try {
          ws = new WebSocket(url);
        } catch {
          resolve({ opened: false, error: true, cspViolation });
          return;
        }
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "ping", from: "electron-renderer" }));
          resolve({ opened: true, error: false, cspViolation });
        };
        ws.onerror = () => setTimeout(() => resolve({ opened: false, error: true, cspViolation }), 100);
      });
    }, wsUrl);
    expect(rendererWs.opened).toBe(false);
    expect(rendererWs.error).toBe(true);
    expect(rendererWs.cspViolation).toMatch(/connect-src/);
    expect(mockWsServer.getClientCount()).toBe(0);
    expect(mockWsServer.getMessages().some((m) => m.data.includes("electron-renderer"))).toBe(false);

    // 5b. The mock WebSocket server itself works end to end for test clients (TASK-QA-008).
    const { WebSocket: NodeWebSocket } = await import("ws");
    const client = new NodeWebSocket(wsUrl);
    const clientReceived = new Promise<string>((resolve, reject) => {
      client.on("message", (raw) => resolve(raw.toString()));
      client.on("error", reject);
    });
    await new Promise<void>((resolve, reject) => {
      client.once("open", () => resolve());
      client.once("error", reject);
    });
    client.send(JSON.stringify({ type: "ping", from: "test-client" }));
    await expect.poll(() => mockWsServer!.getMessages().some((m) => m.data.includes("test-client"))).toBe(true);
    await mockWsServer.broadcast({ type: "agent_step", status: "completed" });
    expect(await clientReceived).toContain("agent_step");
    client.close();

    // 6. Test renderer IPC access via harness evaluation
    const pingResult = await harness.evaluateInRenderer(async () => {
      const conflux = (window as any).conflux;
      return typeof conflux === "object" && conflux !== null;
    });
    expect(pingResult).toBe(true);
  });
});
