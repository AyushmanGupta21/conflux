import { createHash } from "crypto";
import { z } from "zod";

/**
 * Tool Result Provenance SDK (TASK-SDK-TOOL-004)
 *
 * Attaches cryptographically verifiable provenance envelopes to tool execution results,
 * capturing input/output SHA-256 fingerprints, execution duration, and caller identity.
 */

export const toolProvenanceSchema = z.object({
  executionId: z.string().min(1),
  toolName: z.string().min(1),
  toolVersion: z.string().min(1),
  invokedByAgentId: z.string().optional(),
  timestamp: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  inputHash: z.string().min(1),
  outputHash: z.string().min(1),
  environment: z.object({
    nodeVersion: z.string(),
    platform: z.string(),
  }),
});

export type ToolResultProvenance = z.infer<typeof toolProvenanceSchema>;

export function computeSha256(data: unknown): string {
  const json = JSON.stringify(data ?? null);
  return createHash("sha256").update(json).digest("hex");
}

export function createProvenance(params: {
  executionId: string;
  toolName: string;
  toolVersion: string;
  invokedByAgentId?: string | undefined;
  durationMs: number;
  input: unknown;
  output: unknown;
}): ToolResultProvenance {
  return {
    executionId: params.executionId,
    toolName: params.toolName,
    toolVersion: params.toolVersion,
    invokedByAgentId: params.invokedByAgentId,
    timestamp: Date.now(),
    durationMs: params.durationMs,
    inputHash: computeSha256(params.input),
    outputHash: computeSha256(params.output),
    environment: {
      nodeVersion: typeof process !== "undefined" ? process.version : "browser",
      platform: typeof process !== "undefined" ? process.platform : "web",
    },
  };
}
