import { describe, it, expect, afterEach } from "vitest";
import { TempWorkspaceFixture } from "./tempWorkspaceFixture";
import { GitRepoFixture } from "./gitRepoFixture";
import { FakeModelProvider } from "./fakeModelProvider";
import { FakeGitProviderServer } from "./fakeGitProviderServer";
import { MockWebSocketServer } from "./mockWebSocketServer";
import WebSocket from "ws";

describe("Section 79: Testing Foundation Fixtures (TASK-QA-001..008)", () => {
  describe("TASK-QA-004: TempWorkspaceFixture", () => {
    let workspace: TempWorkspaceFixture | null = null;

    afterEach(async () => {
      if (workspace) {
        await workspace.cleanup();
        workspace = null;
      }
    });

    it("creates isolated workspace, writes and reads files, and lists contents", async () => {
      workspace = await TempWorkspaceFixture.create("test-ws-");
      expect(workspace.path).toBeDefined();

      await workspace.writeFile("src/nested/hello.txt", "Hello Conflux World");
      expect(await workspace.exists("src/nested/hello.txt")).toBe(true);
      expect(await workspace.exists("non-existent.txt")).toBe(false);

      const content = await workspace.readFile("src/nested/hello.txt");
      expect(content).toBe("Hello Conflux World");

      const files = await workspace.listFiles();
      expect(files).toContain("src/nested/hello.txt");
    });

    it("seeds node project and monorepo structures", async () => {
      workspace = await TempWorkspaceFixture.create("test-mono-");
      await workspace.initMonorepo(["web", "desktop"], ["core", "ui"]);

      expect(await workspace.exists("pnpm-workspace.yaml")).toBe(true);
      expect(await workspace.exists("apps/web/package.json")).toBe(true);
      expect(await workspace.exists("packages/core/src/index.ts")).toBe(true);
    });
  });

  describe("TASK-QA-005: GitRepoFixture", () => {
    let gitRepo: GitRepoFixture | null = null;

    afterEach(async () => {
      if (gitRepo) {
        await gitRepo.cleanup();
        gitRepo = null;
      }
    });

    it("initializes repository, creates commits, branches, and logs", async () => {
      gitRepo = await GitRepoFixture.create("test-git-");
      expect(await gitRepo.getCurrentBranch()).toBe("main");

      const hash = await gitRepo.commit("Add feature spec", {
        "docs/spec.md": "# Multiplayer Feature\nDetails here.\n",
      });
      expect(hash).toMatch(/^[0-9a-f]{40}$/);

      await gitRepo.createBranch("feature/agent-runtime");
      await gitRepo.checkout("feature/agent-runtime");
      expect(await gitRepo.getCurrentBranch()).toBe("feature/agent-runtime");

      const log = await gitRepo.getLog(5);
      expect(log.length).toBeGreaterThanOrEqual(2);
      expect(log[0]?.message).toBe("Add feature spec");
    });

    it("simulates merge conflict between divergent branches", async () => {
      gitRepo = await GitRepoFixture.create("test-conflict-");
      await gitRepo.createConflict(
        "main",
        "conflict-branch",
        "conflict.txt",
        "Base line version A",
        "Divergent line version B",
      );

      const content = await gitRepo.workspace.readFile("conflict.txt");
      expect(content).toContain("<<<<<<<");
      expect(content).toContain(">>>>>>>");
    });
  });

  describe("TASK-QA-006: FakeModelProvider", () => {
    it("generates completions and records prompt audit logs", async () => {
      const model = new FakeModelProvider({
        defaultResponse: "Default test model answer.",
      });

      model.onPrompt("summarize", "This is a summary.");

      const res1 = await model.generateCompletion("Please summarize this file");
      expect(res1).toBe("This is a summary.");

      const res2 = await model.generateCompletion("What is 2 + 2?");
      expect(res2).toBe("Default test model answer.");

      const history = model.getHistory();
      expect(history.length).toBe(2);
      expect(history[0]?.prompt).toContain("summarize");
    });

    it("streams chunked tokens asynchronously", async () => {
      const model = new FakeModelProvider({
        defaultResponse: "Alpha Beta Gamma Delta",
        tokensPerChunk: 2,
        chunkDelayMs: 2,
      });

      const chunks: string[] = [];
      for await (const chunk of model.streamCompletion("Stream me")) {
        chunks.push(chunk);
      }

      expect(chunks.length).toBeGreaterThanOrEqual(2);
      expect(chunks.join("")).toBe("Alpha Beta Gamma Delta");
    });

    it("generates structured tool calling responses", async () => {
      const model = new FakeModelProvider();
      const toolCall = await model.generateToolCall("format_code", { language: "typescript" });

      expect(toolCall.name).toBe("format_code");
      expect(JSON.parse(toolCall.arguments)).toEqual({ language: "typescript" });
    });

    it("simulates model error injection", async () => {
      const model = new FakeModelProvider();
      model.simulateError(new Error("RateLimitExceeded: 429 Too Many Requests"));

      await expect(model.generateCompletion("Hello")).rejects.toThrow("RateLimitExceeded");
    });
  });

  describe("TASK-QA-007: FakeGitProviderServer", () => {
    let server: FakeGitProviderServer | null = null;

    afterEach(async () => {
      if (server) {
        await server.stop();
        server = null;
      }
    });

    it("handles GitHub authentication, repo queries, branches, and PRs", async () => {
      server = new FakeGitProviderServer();
      const baseUrl = await server.start();
      expect(baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // Authenticated user
      const userRes = await fetch(`${baseUrl}/api/v3/user`, {
        headers: { Authorization: "Bearer ghp_valid_test_token" },
      });
      expect(userRes.status).toBe(200);
      const user = await userRes.json();
      expect(user.login).toBe("octocat");

      // Invalid token
      const unauthRes = await fetch(`${baseUrl}/api/v3/user`, {
        headers: { Authorization: "Bearer invalid_token" },
      });
      expect(unauthRes.status).toBe(401);

      // List repos
      const reposRes = await fetch(`${baseUrl}/api/v3/user/repos`, {
        headers: { Authorization: "Bearer ghp_valid_test_token" },
      });
      expect(reposRes.status).toBe(200);
      const repos = await reposRes.json();
      expect(repos.length).toBeGreaterThanOrEqual(1);

      // Query branches
      const branchesRes = await fetch(`${baseUrl}/repos/conflux-org/conflux-core/branches`, {
        headers: { Authorization: "Bearer ghp_valid_test_token" },
      });
      expect(branchesRes.status).toBe(200);
      const branches = await branchesRes.json();
      expect(branches.some((b: any) => b.name === "main")).toBe(true);

      // Create PR
      const createPrRes = await fetch(`${baseUrl}/repos/conflux-org/conflux-core/pulls`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer ghp_valid_test_token",
        },
        body: JSON.stringify({ title: "New Feature PR" }),
      });
      expect(createPrRes.status).toBe(201);
      const pr = await createPrRes.json();
      expect(pr.number).toBe(42);
      expect(pr.title).toBe("New Feature PR");
    });
  });

  describe("TASK-QA-008: MockWebSocketServer", () => {
    let wsServer: MockWebSocketServer | null = null;

    afterEach(async () => {
      if (wsServer) {
        await wsServer.stop();
        wsServer = null;
      }
    });

    it("connects clients, broadcasts messages, and supports channels", async () => {
      wsServer = new MockWebSocketServer();
      const wsUrl = await wsServer.start();
      expect(wsUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);

      const client1 = new WebSocket(wsUrl);
      const client2 = new WebSocket(wsUrl);

      await Promise.all([
        new Promise((resolve) => client1.on("open", resolve)),
        new Promise((resolve) => client2.on("open", resolve)),
      ]);

      expect(wsServer.getClientCount()).toBe(2);

      // Client 1 sends a message to server
      client1.send(JSON.stringify({ type: "ping", seq: 1 }));

      await new Promise((r) => setTimeout(r, 20));
      const receivedMsgs = wsServer.getMessages();
      expect(receivedMsgs.length).toBeGreaterThanOrEqual(1);
      expect(receivedMsgs[0]?.data).toContain('"ping"');

      // Server broadcasts to clients
      const client2Messages: string[] = [];
      client2.on("message", (raw) => client2Messages.push(raw.toString()));

      await wsServer.broadcast({ type: "presence_update", user: "Alice" });

      await new Promise((r) => setTimeout(r, 20));
      expect(client2Messages.some((m) => m.includes("presence_update"))).toBe(true);

      // Channel subscription
      client2.send(JSON.stringify({ type: "subscribe", channel: "editor-room-1" }));
      await new Promise((r) => setTimeout(r, 20));

      const roomMessages: string[] = [];
      client2.on("message", (raw) => roomMessages.push(raw.toString()));

      await wsServer.sendToChannel("editor-room-1", { type: "cursor", x: 10, y: 20 });
      await new Promise((r) => setTimeout(r, 20));

      expect(roomMessages.some((m) => m.includes('"cursor"'))).toBe(true);

      client1.close();
      client2.close();
    });
  });
});
