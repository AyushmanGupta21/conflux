import { describe, expect, it } from "vitest";
import {
  defineAgent,
  createIntent,
  CapabilityRegistry,
  AgentEventEmitter,
  AgentContext,
  createVerificationContract,
} from "../index";

describe("@conflux/agent-sdk (TASK-SDK-AGENT-001..TASK-SDK-AGENT-006)", () => {
  it("defines and validates agent identity (TASK-SDK-AGENT-001)", () => {
    const agent = defineAgent({
      id: "agent-security-guard",
      name: "SecurityGuard",
      role: "Security Sentinel",
      systemPrompt: "You are an autonomous security auditor.",
      defaultModel: "claude-3-7-sonnet",
      supportedModels: ["claude-3-7-sonnet", "gpt-4o"],
      capabilities: ["vulnerability_scan", "policy_audit"],
      author: "Conflux Security Team",
    });

    expect(agent.id).toBe("agent-security-guard");
    expect(agent.supportsModel("claude-3-7-sonnet")).toBe(true);
    expect(agent.supportsModel("gemini-2-5-pro")).toBe(false);
    expect(agent.capabilities).toContain("vulnerability_scan");

    const json = agent.toJSON();
    expect(json.name).toBe("SecurityGuard");
  });

  it("manages agent intent and goal completion lifecycle (TASK-SDK-AGENT-002)", () => {
    const intent = createIntent("intent-refactor", "Refactor Auth Module", [
      "Read current auth implementation",
      "Draft OAuth2 schema",
      "Execute unit tests",
    ]);

    expect(intent.status).toBe("planning");
    const goals = intent.listGoals();
    expect(goals.length).toBe(3);
    expect(goals[0]?.description).toBe("Read current auth implementation");

    // Start goal 1
    intent.startGoal("goal-1");
    expect(intent.status).toBe("executing");
    expect(intent.getGoal("goal-1")?.status).toBe("active");

    // Complete goals
    intent.completeGoal("goal-1", "Auth uses legacy session tokens");
    expect(intent.getGoal("goal-1")?.status).toBe("completed");
    expect(intent.status).toBe("executing");

    intent.startGoal("goal-2");
    intent.completeGoal("goal-2", "Schema drafted");

    intent.startGoal("goal-3");
    intent.completeGoal("goal-3", "All 12 tests passing");

    expect(intent.isAllGoalsSatisfied()).toBe(true);
    expect(intent.status).toBe("completed");
  });

  it("registers capabilities and matches permission requirements (TASK-SDK-AGENT-003)", () => {
    const registry = new CapabilityRegistry([
      {
        name: "file_read",
        category: "filesystem",
        description: "Read files on disk",
        permissions: ["fs.read"],
        riskLevel: "low",
      },
      {
        name: "shell_exec",
        category: "terminal",
        description: "Execute commands in terminal",
        permissions: ["terminal.exec"],
        riskLevel: "high",
      },
    ]);

    expect(registry.has("file_read")).toBe(true);

    // Matching check
    const match1 = registry.matchRequirements(["file_read"]);
    expect(match1.satisfied).toBe(true);
    expect(match1.missing.length).toBe(0);
    expect(match1.highestRisk).toBe("low");

    const match2 = registry.matchRequirements(["file_read", "shell_exec", "git_push"]);
    expect(match2.satisfied).toBe(false);
    expect(match2.missing).toEqual(["git_push"]);
    expect(match2.highestRisk).toBe("high");
  });

  it("streams agent events and handles observer hooks (TASK-SDK-AGENT-004)", () => {
    const emitter = new AgentEventEmitter();
    const thoughts: string[] = [];

    const unsubscribe = emitter.on("agent:thought", (envelope) => {
      thoughts.push(envelope.payload as string);
    });

    emitter.emit("agent:start", "agent-1", { runId: "r-100" });
    emitter.emit("agent:thought", "agent-1", "Analyzing repository files...");
    emitter.emit("agent:thought", "agent-1", "Identified missing dependency");

    expect(thoughts.length).toBe(2);
    expect(thoughts[0]).toBe("Analyzing repository files...");

    const history = emitter.getHistory();
    expect(history.length).toBe(3);

    unsubscribe();
  });

  it("manages context packing and enforces token budget (TASK-SDK-AGENT-005)", () => {
    const ctx = new AgentContext();

    ctx.addItem({
      id: "sys-prompt",
      type: "system",
      content: "You are a helpful assistant.",
    });

    ctx.addItem({
      id: "doc-1",
      type: "file",
      path: "src/auth.ts",
      content: "export function authenticate() { return true; }",
    });

    expect(ctx.getTotalTokens()).toBeGreaterThan(10);

    const formatted = ctx.formatForPrompt();
    expect(formatted).toContain("### File: src/auth.ts");

    // Budget enforcement
    ctx.enforceBudget(10);
    // Non-system item should be evicted
    expect(ctx.getItem("doc-1")).toBeNull();
    expect(ctx.getItem("sys-prompt")).not.toBeNull();
  });

  it("runs verification contract and validates diagnostics (TASK-SDK-AGENT-006)", async () => {
    const contract = createVerificationContract();

    contract.addAssertion({
      id: "assert-build",
      name: "Bundle Build Check",
      severity: "error",
      check: async () => true,
    });

    contract.addAssertion({
      id: "assert-linter",
      name: "Linting Rules",
      severity: "warning",
      check: async () => ({ passed: false, message: "Unused variable in test.ts" }),
    });

    const result = await contract.verifyAll();
    // Error assertions all passed, warning failed -> overall still passes
    expect(result.passed).toBe(true);
    expect(result.totalChecks).toBe(2);
    expect(result.passedChecks).toBe(1);
    expect(result.failedChecks).toBe(1);
    expect(result.diagnostics[1]?.message).toBe("Unused variable in test.ts");
  });
});
