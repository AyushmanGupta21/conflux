import { z } from "zod";
import { ToolCapability, ToolCapabilityInput, createCapability } from "./capability";
import { ToolResultProvenance, createProvenance } from "./provenance";
import { ToolAuditManager, globalAuditManager } from "./audit";
import { validateParameters } from "./schema";

/**
 * Tool Definition SDK (TASK-SDK-TOOL-001)
 *
 * Provides a declarative framework for defining tools with strict type inference,
 * runtime validation, capability verification, provenance stamping, and audit logging.
 */

export interface ToolExecutionContext {
  executionId?: string | undefined;
  invokedByAgentId?: string | undefined;
  workspacePath?: string | undefined;
  customAuditManager?: ToolAuditManager | undefined;
}

export interface ToolExecutionResponse<TOutput> {
  success: boolean;
  data: TOutput;
  provenance: ToolResultProvenance;
}

export interface ToolDefinitionConfig<TInput, TOutput> {
  name: string;
  version?: string | undefined;
  description: string;
  parameters: z.ZodType<TInput>;
  capabilities?: ToolCapabilityInput | undefined;
  execute: (input: TInput, context: ToolExecutionContext) => Promise<TOutput> | TOutput;
}

export class ExecutableTool<TInput, TOutput> {
  public readonly name: string;
  public readonly version: string;
  public readonly description: string;
  public readonly parametersSchema: z.ZodType<TInput>;
  public readonly capabilities: ToolCapability;
  private readonly handler: (input: TInput, context: ToolExecutionContext) => Promise<TOutput> | TOutput;

  constructor(config: ToolDefinitionConfig<TInput, TOutput>) {
    this.name = config.name;
    this.version = config.version ?? "1.0.0";
    this.description = config.description;
    this.parametersSchema = config.parameters;
    this.capabilities = createCapability(
      config.capabilities ?? {
        name: config.name,
        description: config.description,
        permissions: [],
        riskTier: "low",
      }
    );
    this.handler = config.execute;
  }

  public async run(
    rawInput: unknown,
    context: ToolExecutionContext = {}
  ): Promise<ToolExecutionResponse<TOutput>> {
    const startTime = Date.now();
    const executionId =
      context.executionId ?? `tool-exec-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const auditManager = context.customAuditManager ?? globalAuditManager;

    // 1. Audit Before Hook (TASK-SDK-TOOL-005)
    const allowed = await auditManager.dispatchBefore({
      toolName: this.name,
      input: rawInput,
      invokedByAgentId: context.invokedByAgentId,
    });

    if (!allowed) {
      await auditManager.dispatchAfter({
        id: executionId,
        toolName: this.name,
        toolVersion: this.version,
        invokedByAgentId: context.invokedByAgentId,
        timestamp: Date.now(),
        status: "rejected",
        input: rawInput,
        error: "Execution blocked by pre-execution audit hook",
      });
      throw new Error(`Tool execution rejected by policy: ${this.name}`);
    }

    // 2. Schema Validation (TASK-SDK-TOOL-002)
    const validation = validateParameters(this.parametersSchema, rawInput);
    if (!validation.success || validation.data === undefined) {
      const errorMsg = `Parameter validation failed: ${(validation.errors ?? []).join("; ")}`;
      await auditManager.dispatchAfter({
        id: executionId,
        toolName: this.name,
        toolVersion: this.version,
        invokedByAgentId: context.invokedByAgentId,
        timestamp: Date.now(),
        status: "failure",
        input: rawInput,
        error: errorMsg,
      });
      throw new Error(errorMsg);
    }

    // 3. Execution & Provenance Capture (TASK-SDK-TOOL-001, TASK-SDK-TOOL-004)
    try {
      const output = await this.handler(validation.data, {
        ...context,
        executionId,
      });

      const durationMs = Date.now() - startTime;
      const provenance = createProvenance({
        executionId,
        toolName: this.name,
        toolVersion: this.version,
        invokedByAgentId: context.invokedByAgentId,
        durationMs,
        input: validation.data,
        output,
      });

      // 4. Audit After Hook (TASK-SDK-TOOL-005)
      await auditManager.dispatchAfter({
        id: executionId,
        toolName: this.name,
        toolVersion: this.version,
        invokedByAgentId: context.invokedByAgentId,
        timestamp: Date.now(),
        status: "success",
        input: validation.data,
        output,
        provenance,
      });

      return {
        success: true,
        data: output,
        provenance,
      };
    } catch (err: unknown) {
      const durationMs = Date.now() - startTime;
      const errorMsg = err instanceof Error ? err.message : String(err);

      await auditManager.dispatchAfter({
        id: executionId,
        toolName: this.name,
        toolVersion: this.version,
        invokedByAgentId: context.invokedByAgentId,
        timestamp: Date.now(),
        status: "failure",
        input: validation.data,
        error: errorMsg,
      });

      throw err;
    }
  }
}

export function defineTool<TInput, TOutput>(
  config: ToolDefinitionConfig<TInput, TOutput>
): ExecutableTool<TInput, TOutput> {
  return new ExecutableTool(config);
}
