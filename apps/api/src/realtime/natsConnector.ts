import type { ConnectionOptions, NatsConnection } from "nats";

/**
 * Connects to NATS without blocking start-up: if NATS is unreachable when the API starts,
 * keep trying in the background with a bounded exponential backoff (logged), and hand the
 * connection over once it exists. After that, the client's own reconnect logic takes over
 * (`reconnect: true`, unlimited attempts), so live delivery resumes after any later outage.
 */
export interface NatsConnectorOptions {
  connect: (options: ConnectionOptions) => Promise<NatsConnection>;
  options: ConnectionOptions;
  onConnected: (nc: NatsConnection) => void | Promise<void>;
  log?: (level: "info" | "warn", message: string, extra?: Record<string, unknown>) => void;
  initialDelayMs?: number;
  maxDelayMs?: number;
}

export interface NatsConnector {
  /** Resolves with the first connection (never rejects); null if stopped first. */
  readonly ready: Promise<NatsConnection | null>;
  stop(): void;
}

export function connectNatsInBackground(opts: NatsConnectorOptions): NatsConnector {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let wake: (() => void) | null = null;
  const initial = opts.initialDelayMs ?? 1_000;
  const max = opts.maxDelayMs ?? 30_000;

  const ready = (async (): Promise<NatsConnection | null> => {
    for (let attempt = 0; !stopped; attempt += 1) {
      try {
        const nc = await opts.connect({ ...opts.options, reconnect: true, maxReconnectAttempts: -1 });
        if (stopped) {
          await nc.close().catch(() => undefined);
          return null;
        }
        if (attempt > 0) opts.log?.("info", "NATS connected; realtime fan-out resumed", { attempts: attempt + 1 });
        await opts.onConnected(nc);
        return nc;
      } catch (error) {
        const delay = Math.min(max, initial * 2 ** Math.min(attempt, 16));
        opts.log?.("warn", "NATS unavailable; realtime fan-out paused, retrying", {
          error: error instanceof Error ? error.message : String(error),
          retry_in_ms: delay,
        });
        await new Promise<void>((resolve) => {
          wake = resolve;
          timer = setTimeout(resolve, delay);
          timer.unref();
        });
      }
    }
    return null;
  })();

  return {
    ready,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      wake?.();
    },
  };
}
