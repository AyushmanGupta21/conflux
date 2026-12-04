import { z } from "zod";

/**
 * Agent Event SDK (TASK-SDK-AGENT-004)
 *
 * Provides real-time event streaming and observation hooks during agent execution:
 * start, thoughts, tool calls, results, verification checkpoints, and completion.
 */

export const agentEventTypeSchema = z.enum([
  "agent:start",
  "agent:thought",
  "agent:tool_call",
  "agent:tool_result",
  "agent:intent_changed",
  "agent:verification",
  "agent:complete",
  "agent:error",
]);

export type AgentEventType = z.infer<typeof agentEventTypeSchema>;

export interface AgentEventEnvelope<T = unknown> {
  id: string;
  type: AgentEventType;
  agentId: string;
  timestamp: number;
  payload: T;
}

export type AgentEventListener<T = unknown> = (event: AgentEventEnvelope<T>) => void;

export class AgentEventEmitter {
  private listeners: Map<AgentEventType | "*", Set<AgentEventListener<any>>> = new Map();
  private history: AgentEventEnvelope<any>[] = [];

  public emit<T>(type: AgentEventType, agentId: string, payload: T): AgentEventEnvelope<T> {
    const envelope: AgentEventEnvelope<T> = {
      id: `evt-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type,
      agentId,
      timestamp: Date.now(),
      payload,
    };

    this.history.push(envelope);

    // Specific listeners
    const specific = this.listeners.get(type);
    if (specific) {
      for (const fn of specific) {
        try {
          fn(envelope);
        } catch {
          // Swallow listener errors to protect agent run
        }
      }
    }

    // Wildcard listeners
    const wildcard = this.listeners.get("*");
    if (wildcard) {
      for (const fn of wildcard) {
        try {
          fn(envelope);
        } catch {
          // Swallow listener errors
        }
      }
    }

    return envelope;
  }

  public on<T = unknown>(type: AgentEventType | "*", listener: AgentEventListener<T>): () => void {
    if (!this.listeners.has(type)) {
      this.listeners.set(type, new Set());
    }
    this.listeners.get(type)!.add(listener);

    return () => {
      this.listeners.get(type)?.delete(listener);
    };
  }

  public getHistory(type?: AgentEventType): AgentEventEnvelope[] {
    if (type) {
      return this.history.filter((e) => e.type === type);
    }
    return [...this.history];
  }

  public clear(): void {
    this.history = [];
    this.listeners.clear();
  }
}
