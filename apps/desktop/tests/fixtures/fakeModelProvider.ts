export interface FakeModelChunk {
  delta: string;
  index: number;
}

export interface FakeModelOptions {
  defaultResponse?: string;
  chunkDelayMs?: number;
  tokensPerChunk?: number;
  simulateError?: Error | null;
}

export interface PromptLogEntry {
  timestamp: number;
  prompt: string;
  response: string;
  isError: boolean;
}

export class FakeModelProvider {
  private defaultResponse: string;
  private chunkDelayMs: number;
  private tokensPerChunk: number;
  private simulatedError: Error | null = null;
  private customHandlers: Map<string | RegExp, string | (() => string)> = new Map();
  private history: PromptLogEntry[] = [];

  constructor(options: FakeModelOptions = {}) {
    this.defaultResponse = options.defaultResponse ?? "Generated response from FakeModelProvider.";
    this.chunkDelayMs = options.chunkDelayMs ?? 5;
    this.tokensPerChunk = options.tokensPerChunk ?? 4;
    this.simulatedError = options.simulateError ?? null;
  }

  public onPrompt(pattern: string | RegExp, response: string | (() => string)): this {
    this.customHandlers.set(pattern, response);
    return this;
  }

  public simulateError(error: Error | null): this {
    this.simulatedError = error;
    return this;
  }

  public resolveResponse(prompt: string): string {
    if (this.simulatedError) {
      throw this.simulatedError;
    }

    for (const [pattern, handler] of this.customHandlers) {
      if (typeof pattern === "string" && prompt.includes(pattern)) {
        return typeof handler === "function" ? handler() : handler;
      }
      if (pattern instanceof RegExp && pattern.test(prompt)) {
        return typeof handler === "function" ? handler() : handler;
      }
    }

    return this.defaultResponse;
  }

  public async generateCompletion(prompt: string): Promise<string> {
    try {
      const response = this.resolveResponse(prompt);
      this.history.push({
        timestamp: Date.now(),
        prompt,
        response,
        isError: false,
      });
      return response;
    } catch (err) {
      this.history.push({
        timestamp: Date.now(),
        prompt,
        response: String(err),
        isError: true,
      });
      throw err;
    }
  }

  public async *streamCompletion(prompt: string): AsyncGenerator<string, string, unknown> {
    const response = await this.generateCompletion(prompt);
    const words = response.split(/(\s+)/);
    
    let buffer = "";
    for (let i = 0; i < words.length; i += this.tokensPerChunk) {
      const chunk = words.slice(i, i + this.tokensPerChunk).join("");
      buffer += chunk;
      if (this.chunkDelayMs > 0) {
        await new Promise((r) => setTimeout(r, this.chunkDelayMs));
      }
      yield chunk;
    }

    return buffer;
  }

  public async generateToolCall(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ name: string; arguments: string }> {
    const rawJson = JSON.stringify(args);
    this.history.push({
      timestamp: Date.now(),
      prompt: `[TOOL_CALL:${toolName}]`,
      response: rawJson,
      isError: false,
    });

    return {
      name: toolName,
      arguments: rawJson,
    };
  }

  public getHistory(): readonly PromptLogEntry[] {
    return [...this.history];
  }

  public reset(): void {
    this.customHandlers.clear();
    this.simulatedError = null;
    this.history = [];
  }
}
