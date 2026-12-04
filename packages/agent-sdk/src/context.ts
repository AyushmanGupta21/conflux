import { z } from "zod";

/**
 * Agent Context SDK (TASK-SDK-AGENT-005)
 *
 * Context window engineering utilities for agents: managing active files,
 * short-term memory, tokens budgeting, and structured prompt assembly.
 */

export const contextItemTypeSchema = z.enum(["file", "memory", "snippet", "system"]);
export type ContextItemType = z.infer<typeof contextItemTypeSchema>;

export interface ContextItem {
  id: string;
  type: ContextItemType;
  content: string;
  path?: string | undefined;
  estimatedTokens: number;
}

export class AgentContext {
  private items: Map<string, ContextItem> = new Map();

  /**
   * Fast token estimation (~4 chars per token rule of thumb for English/Code).
   */
  public static estimateTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
  }

  public addItem(item: {
    id: string;
    type: ContextItemType;
    content: string;
    path?: string | undefined;
  }): ContextItem {
    const estimatedTokens = AgentContext.estimateTokens(item.content);
    const contextItem: ContextItem = {
      id: item.id,
      type: item.type,
      content: item.content,
      path: item.path,
      estimatedTokens,
    };

    this.items.set(item.id, contextItem);
    return contextItem;
  }

  public removeItem(id: string): boolean {
    return this.items.delete(id);
  }

  public getItem(id: string): ContextItem | null {
    return this.items.get(id) ?? null;
  }

  public listItems(): ContextItem[] {
    return Array.from(this.items.values());
  }

  public getTotalTokens(): number {
    let total = 0;
    for (const item of this.items.values()) {
      total += item.estimatedTokens;
    }
    return total;
  }

  /**
   * Truncates context items from oldest to newest if total tokens exceed maxTokens.
   */
  public enforceBudget(maxTokens: number): void {
    while (this.getTotalTokens() > maxTokens && this.items.size > 0) {
      // Find first non-system item to evict
      let evictedKey: string | null = null;
      for (const [key, val] of this.items.entries()) {
        if (val.type !== "system") {
          evictedKey = key;
          break;
        }
      }

      if (!evictedKey) {
        // Only system items remain, stop
        break;
      }

      this.items.delete(evictedKey);
    }
  }

  /**
   * Formats all items into structured context markdown for system prompts.
   */
  public formatForPrompt(): string {
    const parts: string[] = [];

    for (const item of this.items.values()) {
      if (item.type === "file") {
        parts.push(`### File: ${item.path ?? item.id}\n\`\`\`\n${item.content}\n\`\`\``);
      } else if (item.type === "memory") {
        parts.push(`### Memory: ${item.id}\n${item.content}`);
      } else if (item.type === "snippet") {
        parts.push(`### Snippet: ${item.id}\n${item.content}`);
      } else {
        parts.push(item.content);
      }
    }

    return parts.join("\n\n");
  }
}
