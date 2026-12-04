import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  defineTool,
  createCapability,
  ToolAuditManager,
  computeSha256,
} from "../index";

describe("@conflux/tool-sdk (TASK-SDK-TOOL-001..TASK-SDK-TOOL-005)", () => {
  it("defines and executes a tool with input/output (TASK-SDK-TOOL-001)", async () => {
    const uppercaseTool = defineTool({
      name: "uppercase",
      version: "1.0.0",
      description: "Converts text to uppercase",
      parameters: z.object({
        text: z.string().min(1),
      }),
      execute: async ({ text }) => {
        return { transformed: text.toUpperCase() };
      },
    });

    expect(uppercaseTool.name).toBe("uppercase");
    expect(uppercaseTool.version).toBe("1.0.0");

    const res = await uppercaseTool.run({ text: "conflux workspace" });
    expect(res.success).toBe(true);
    expect(res.data.transformed).toBe("CONFLUX WORKSPACE");
    expect(res.provenance).toBeDefined();
  });

  it("validates input schema and rejects invalid arguments (TASK-SDK-TOOL-002)", async () => {
    const mathTool = defineTool({
      name: "calculate_area",
      description: "Calculates rectangle area",
      parameters: z.object({
        width: z.number().positive(),
        height: z.number().positive(),
      }),
      execute: ({ width, height }) => ({ area: width * height }),
    });

    // Valid invocation
    const valid = await mathTool.run({ width: 10, height: 20 });
    expect(valid.data.area).toBe(200);

    // Invalid parameter types
    await expect(mathTool.run({ width: "invalid", height: -5 })).rejects.toThrow(
      /Parameter validation failed/
    );
  });

  it("declares and enforces capabilities and risk tiers (TASK-SDK-TOOL-003)", () => {
    const cap = createCapability({
      name: "database_migration",
      description: "Applies DDL schema changes to production database",
      permissions: ["db.write", "db.admin"],
      riskTier: "critical",
      requiresApproval: true,
    });

    expect(cap.name).toBe("database_migration");
    expect(cap.riskTier).toBe("critical");
    expect(cap.requiresApproval).toBe(true);
    expect(cap.permissions).toContain("db.admin");
  });

  it("stamps execution provenance with SHA-256 fingerprints and duration (TASK-SDK-TOOL-004)", async () => {
    const testTool = defineTool({
      name: "hash_check",
      description: "Verifies provenance generation",
      parameters: z.object({ inputData: z.string() }),
      execute: ({ inputData }) => ({ outputData: `processed-${inputData}` }),
    });

    const res = await testTool.run(
      { inputData: "secret-key-123" },
      { invokedByAgentId: "agent-crypto-42" }
    );

    expect(res.provenance.invokedByAgentId).toBe("agent-crypto-42");
    expect(res.provenance.toolName).toBe("hash_check");
    expect(res.provenance.inputHash).toBe(computeSha256({ inputData: "secret-key-123" }));
    expect(res.provenance.outputHash).toBe(
      computeSha256({ outputData: "processed-secret-key-123" })
    );
    expect(res.provenance.durationMs).toBeGreaterThanOrEqual(0);
    expect(res.provenance.environment.nodeVersion).toBeDefined();
  });

  it("triggers pre/post audit hooks and records execution history (TASK-SDK-TOOL-005)", async () => {
    const auditManager = new ToolAuditManager();
    const beforeCalls: string[] = [];
    const afterCalls: string[] = [];

    auditManager.registerBeforeHook((ctx) => {
      beforeCalls.push(ctx.toolName);
      if (ctx.toolName === "dangerous_nuke") {
        return false; // Block execution
      }
      return true;
    });

    auditManager.registerAfterHook((record) => {
      afterCalls.push(`${record.toolName}:${record.status}`);
    });

    const normalTool = defineTool({
      name: "safe_tool",
      description: "Safe operation",
      parameters: z.object({ id: z.string() }),
      execute: ({ id }) => ({ ok: id }),
    });

    const dangerousTool = defineTool({
      name: "dangerous_nuke",
      description: "Dangerous operation",
      parameters: z.object({ target: z.string() }),
      execute: ({ target }) => ({ nuke: target }),
    });

    // 1. Normal tool execution
    const res = await normalTool.run({ id: "item-1" }, { customAuditManager: auditManager });
    expect(res.data.ok).toBe("item-1");
    expect(beforeCalls).toContain("safe_tool");
    expect(afterCalls).toContain("safe_tool:success");

    // 2. Blocked tool execution
    await expect(
      dangerousTool.run({ target: "all" }, { customAuditManager: auditManager })
    ).rejects.toThrow(/rejected by policy/);

    expect(beforeCalls).toContain("dangerous_nuke");
    expect(afterCalls).toContain("dangerous_nuke:rejected");

    const records = auditManager.getRecords();
    expect(records.length).toBe(2);
    expect(records[1]?.status).toBe("rejected");
  });
});
