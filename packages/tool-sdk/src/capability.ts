import { z } from "zod";

/**
 * Tool Capability SDK (TASK-SDK-TOOL-003)
 *
 * Provides declarative security capability models, permission tiers,
 * and user approval gating for tools.
 */

export const toolRiskTierSchema = z.enum(["low", "medium", "high", "critical"]);
export type ToolRiskTier = z.infer<typeof toolRiskTierSchema>;

export const toolCapabilitySchema = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  permissions: z.array(z.string()).default([]),
  riskTier: toolRiskTierSchema.default("low"),
  requiresApproval: z.boolean().default(false),
});

export type ToolCapabilityInput = z.input<typeof toolCapabilitySchema>;
export type ToolCapability = z.output<typeof toolCapabilitySchema>;

export function createCapability(config: ToolCapabilityInput): ToolCapability {
  return toolCapabilitySchema.parse(config);
}
