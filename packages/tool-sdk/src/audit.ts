import { z } from "zod";
import { ToolResultProvenance } from "./provenance";

/**
 * Tool Audit Hooks SDK (TASK-SDK-TOOL-005)
 *
 * Implements pre- and post-execution hooks, audit trail logging,
 * and security interceptors for all tool invocations.
 */

export const toolAuditStatusSchema = z.enum(["success", "failure", "rejected"]);
export type ToolAuditStatus = z.infer<typeof toolAuditStatusSchema>;

export interface ToolAuditRecord {
  id: string;
  toolName: string;
  toolVersion: string;
  invokedByAgentId?: string | undefined;
  timestamp: number;
  status: ToolAuditStatus;
  input: unknown;
  output?: unknown | undefined;
  error?: string | undefined;
  provenance?: ToolResultProvenance | undefined;
}

export type BeforeExecuteHook = (context: {
  toolName: string;
  input: unknown;
  invokedByAgentId?: string | undefined;
}) => Promise<boolean | void> | boolean | void;

export type AfterExecuteHook = (record: ToolAuditRecord) => Promise<void> | void;

export class ToolAuditManager {
  private beforeHooks: BeforeExecuteHook[] = [];
  private afterHooks: AfterExecuteHook[] = [];
  private records: ToolAuditRecord[] = [];

  public registerBeforeHook(hook: BeforeExecuteHook): () => void {
    this.beforeHooks.push(hook);
    return () => {
      this.beforeHooks = this.beforeHooks.filter((h) => h !== hook);
    };
  }

  public registerAfterHook(hook: AfterExecuteHook): () => void {
    this.afterHooks.push(hook);
    return () => {
      this.afterHooks = this.afterHooks.filter((h) => h !== hook);
    };
  }

  public async dispatchBefore(context: {
    toolName: string;
    input: unknown;
    invokedByAgentId?: string | undefined;
  }): Promise<boolean> {
    for (const hook of this.beforeHooks) {
      const allowed = await hook(context);
      if (allowed === false) {
        return false;
      }
    }
    return true;
  }

  public async dispatchAfter(record: ToolAuditRecord): Promise<void> {
    this.records.push(record);
    for (const hook of this.afterHooks) {
      try {
        await hook(record);
      } catch {
        // Prevent hook failure from breaking execution
      }
    }
  }

  public getRecords(filter?: { toolName?: string; status?: ToolAuditStatus }): ToolAuditRecord[] {
    let result = [...this.records];
    if (filter?.toolName) {
      result = result.filter((r) => r.toolName === filter.toolName);
    }
    if (filter?.status) {
      result = result.filter((r) => r.status === filter.status);
    }
    return result;
  }

  public clear(): void {
    this.records = [];
  }
}

export const globalAuditManager = new ToolAuditManager();
