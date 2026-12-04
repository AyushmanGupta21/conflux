import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { IncomingMessage } from "node:http";

export interface MockWsMessage {
  clientId: string;
  data: string;
  timestamp: number;
}

export interface MockWsOptions {
  simulatedLatencyMs?: number;
}

export class MockWebSocketServer {
  private wss: WebSocketServer | null = null;
  private clients: Map<string, WebSocket> = new Map();
  private channels: Map<string, Set<string>> = new Map();
  private messages: MockWsMessage[] = [];
  private simulatedLatencyMs: number;
  private port = 0;
  private clientCounter = 0;

  constructor(options: MockWsOptions = {}) {
    this.simulatedLatencyMs = options.simulatedLatencyMs ?? 0;
  }

  public async start(): Promise<string> {
    return new Promise((resolve, reject) => {
      this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });

      this.wss.on("listening", () => {
        const addr = this.wss?.address();
        if (addr && typeof addr === "object") {
          this.port = addr.port;
          resolve(`ws://127.0.0.1:${this.port}`);
        } else {
          reject(new Error("Unable to retrieve WebSocket server address"));
        }
      });

      this.wss.on("connection", (ws: WebSocket, _req: IncomingMessage) => {
        const clientId = `client-${++this.clientCounter}`;
        this.clients.set(clientId, ws);

        ws.on("message", (raw: RawData) => {
          const data = raw.toString();
          this.messages.push({
            clientId,
            data,
            timestamp: Date.now(),
          });

          // Handle automatic channel subscription protocol
          try {
            const parsed = JSON.parse(data);
            if (parsed.type === "subscribe" && typeof parsed.channel === "string") {
              if (!this.channels.has(parsed.channel)) {
                this.channels.set(parsed.channel, new Set());
              }
              this.channels.get(parsed.channel)!.add(clientId);
            }
          } catch {
            // Non-JSON message
          }
        });

        ws.on("close", () => {
          this.clients.delete(clientId);
          for (const members of this.channels.values()) {
            members.delete(clientId);
          }
        });
      });

      this.wss.on("error", reject);
    });
  }

  public getPort(): number {
    return this.port;
  }

  public getUrl(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  public getClientCount(): number {
    return this.clients.size;
  }

  public getMessages(): readonly MockWsMessage[] {
    return [...this.messages];
  }

  public async broadcast(message: string | Record<string, unknown>, exceptClientId?: string): Promise<void> {
    const payload = typeof message === "string" ? message : JSON.stringify(message);

    if (this.simulatedLatencyMs > 0) {
      await new Promise((r) => setTimeout(r, this.simulatedLatencyMs));
    }

    for (const [id, client] of this.clients) {
      if (id !== exceptClientId && client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  public async sendToChannel(channel: string, message: string | Record<string, unknown>): Promise<void> {
    const subscribers = this.channels.get(channel);
    if (!subscribers) return;

    const payload = typeof message === "string" ? message : JSON.stringify(message);

    if (this.simulatedLatencyMs > 0) {
      await new Promise((r) => setTimeout(r, this.simulatedLatencyMs));
    }

    for (const clientId of subscribers) {
      const client = this.clients.get(clientId);
      if (client && client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  }

  public disconnectClient(clientId: string): void {
    const client = this.clients.get(clientId);
    if (client) {
      client.close(1000, "Simulated disconnect");
      this.clients.delete(clientId);
    }
  }

  public disconnectAll(): void {
    for (const client of this.clients.values()) {
      client.close(1000, "Server shutting down");
    }
    this.clients.clear();
    this.channels.clear();
  }

  public async stop(): Promise<void> {
    this.disconnectAll();
    return new Promise((resolve) => {
      if (!this.wss) {
        resolve();
        return;
      }
      this.wss.close(() => {
        this.wss = null;
        resolve();
      });
    });
  }
}
