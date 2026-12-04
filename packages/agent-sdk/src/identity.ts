import { z } from "zod";

/**
 * Agent Identity SDK (TASK-SDK-AGENT-001)
 *
 * Provides declarative identity definitions for Conflux agents,
 * establishing persona, supported models, vendor configs, and system prompts.
 */

export const agentIdentityConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  version: z.string().default("1.0.0"),
  description: z.string().optional(),
  author: z.string().optional(),
  systemPrompt: z.string().min(1),
  defaultModel: z.string().min(1),
  supportedModels: z.array(z.string()).min(1),
  capabilities: z.array(z.string()).default([]),
  metadata: z.record(z.unknown()).optional(),
});

export type AgentIdentityInput = z.input<typeof agentIdentityConfigSchema>;
export type AgentIdentityConfig = z.output<typeof agentIdentityConfigSchema>;

export class AgentIdentity {
  public readonly id: string;
  public readonly name: string;
  public readonly role: string;
  public readonly version: string;
  public readonly description: string;
  public readonly author: string;
  public readonly systemPrompt: string;
  public readonly defaultModel: string;
  public readonly supportedModels: readonly string[];
  public readonly capabilities: readonly string[];
  public readonly metadata: Readonly<Record<string, unknown>>;

  constructor(config: AgentIdentityInput) {
    const validated = agentIdentityConfigSchema.parse(config);
    this.id = validated.id;
    this.name = validated.name;
    this.role = validated.role;
    this.version = validated.version;
    this.description = validated.description ?? "";
    this.author = validated.author ?? "anonymous";
    this.systemPrompt = validated.systemPrompt;
    this.defaultModel = validated.defaultModel;
    this.supportedModels = Object.freeze([...validated.supportedModels]);
    this.capabilities = Object.freeze([...validated.capabilities]);
    this.metadata = Object.freeze({ ...(validated.metadata ?? {}) });
  }

  public supportsModel(modelName: string): boolean {
    return this.supportedModels.includes(modelName);
  }

  public toJSON(): AgentIdentityConfig {
    return {
      id: this.id,
      name: this.name,
      role: this.role,
      version: this.version,
      description: this.description,
      author: this.author,
      systemPrompt: this.systemPrompt,
      defaultModel: this.defaultModel,
      supportedModels: [...this.supportedModels],
      capabilities: [...this.capabilities],
      metadata: { ...this.metadata },
    };
  }
}

/**
 * Helper to define an agent identity with schema validation.
 */
export function defineAgent(config: AgentIdentityInput): AgentIdentity {
  return new AgentIdentity(config);
}
