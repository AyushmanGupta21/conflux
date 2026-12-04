import { z } from "zod";

/**
 * Agent Capability SDK (TASK-SDK-AGENT-003)
 *
 * Models fine-grained capabilities, permission demands, and matching
 * logic to ensure agents have necessary tools and rights before execution.
 */

export const capabilityCategorySchema = z.enum([
  "filesystem",
  "terminal",
  "network",
  "code_analysis",
  "verification",
  "custom",
]);
export type CapabilityCategory = z.infer<typeof capabilityCategorySchema>;

export const riskLevelSchema = z.enum(["low", "medium", "high", "critical"]);
export type RiskLevel = z.infer<typeof riskLevelSchema>;

export const capabilityDefinitionSchema = z.object({
  name: z.string().min(1),
  category: capabilityCategorySchema,
  description: z.string().min(1),
  permissions: z.array(z.string()).default([]),
  riskLevel: riskLevelSchema.default("low"),
});

export type CapabilityDefinition = z.infer<typeof capabilityDefinitionSchema>;

export class CapabilityRegistry {
  private capabilities: Map<string, CapabilityDefinition> = new Map();

  constructor(initial: CapabilityDefinition[] = []) {
    initial.forEach((cap) => this.register(cap));
  }

  public register(cap: CapabilityDefinition): void {
    const validated = capabilityDefinitionSchema.parse(cap);
    this.capabilities.set(validated.name, validated);
  }

  public has(name: string): boolean {
    return this.capabilities.has(name);
  }

  public get(name: string): CapabilityDefinition | null {
    return this.capabilities.get(name) ?? null;
  }

  public list(): CapabilityDefinition[] {
    return Array.from(this.capabilities.values());
  }

  public matchRequirements(required: string[]): {
    satisfied: boolean;
    missing: string[];
    highestRisk: RiskLevel;
  } {
    const missing: string[] = [];
    let highestRisk: RiskLevel = "low";

    const riskRanks: Record<RiskLevel, number> = {
      low: 1,
      medium: 2,
      high: 3,
      critical: 4,
    };

    for (const req of required) {
      const found = this.capabilities.get(req);
      if (!found) {
        missing.push(req);
      } else {
        if (riskRanks[found.riskLevel] > riskRanks[highestRisk]) {
          highestRisk = found.riskLevel;
        }
      }
    }

    return {
      satisfied: missing.length === 0,
      missing,
      highestRisk,
    };
  }
}
