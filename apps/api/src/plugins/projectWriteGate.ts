import type { FastifyInstance, FastifyRequest, preHandlerHookHandler } from "fastify";
import { ApiError } from "../errors";

/**
 * Per-project write gate (load test, docs/ops/load-test.md).
 *
 * Every write that records a project event takes the project's row lock to allocate the next
 * event sequence (`appendEvent`), so writes to one project run one at a time in Postgres. When
 * many agents write to the same project at once, each waiting writer used to hold a pooled
 * connection while it waited for that lock — the pool ran dry and every other request (reads,
 * heartbeats, other projects) queued behind them for seconds.
 *
 * The gate lets at most `perProject` writes per project into the handler at a time on this
 * instance; the rest wait in memory *without* a database connection, in arrival order. It runs
 * after authentication and tenant resolution (it is appended to each route's own preHandlers),
 * so only signed-in callers can occupy it, and it changes nothing about what the database does:
 * the same transactions run, in the same way, just not more of them at once than can progress.
 *
 * Heartbeats are not gated: they take no project lock and must not wait behind writes.
 */
export interface ProjectWriteGateOptions {
  perProject?: number;
  /** Writers allowed to wait per project before new ones are turned away (503, retryable). */
  maxQueue?: number;
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const UNGATED = [/\/heartbeat$/];

interface Gate {
  active: number;
  queue: Array<() => void>;
}

declare module "fastify" {
  interface FastifyRequest {
    projectWriteRelease?: () => void;
  }
}

export function registerProjectWriteGate(app: FastifyInstance, options: ProjectWriteGateOptions = {}): void {
  const perProject = options.perProject ?? 3;
  const maxQueue = options.maxQueue ?? 500;
  const gates = new Map<string, Gate>();

  const release = (projectId: string): void => {
    const gate = gates.get(projectId);
    if (!gate) return;
    const next = gate.queue.shift();
    if (next) {
      next(); // the slot passes straight to the next writer
      return;
    }
    gate.active -= 1;
    if (gate.active === 0) gates.delete(projectId);
  };

  const enter: preHandlerHookHandler = async (request, reply) => {
    const projectId = (request.params as { projectId?: unknown } | undefined)?.projectId;
    if (typeof projectId !== "string") return;
    let gate = gates.get(projectId);
    if (!gate) {
      gate = { active: 0, queue: [] };
      gates.set(projectId, gate);
    }
    if (gate.active < perProject) {
      gate.active += 1;
    } else {
      if (gate.queue.length >= maxQueue) throw new ApiError("SERVER_UNAVAILABLE", "The project is busy. Try again shortly.");
      await new Promise<void>((resolve) => gate!.queue.push(resolve));
    }
    let released = false;
    request.projectWriteRelease = () => {
      if (released) return;
      released = true;
      release(projectId);
    };
    // Released when the response is sent, or when the client goes away (whichever is first).
    reply.raw.once("close", request.projectWriteRelease);
    if (reply.raw.destroyed) {
      request.projectWriteRelease();
      throw new ApiError("SERVER_UNAVAILABLE", "The request was cancelled.");
    }
  };

  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (!methods.some((m) => MUTATING.has(m))) return;
    if (!route.url.includes(":projectId") || UNGATED.some((re) => re.test(route.url))) return;
    const existing = route.preHandler ? (Array.isArray(route.preHandler) ? route.preHandler : [route.preHandler]) : [];
    route.preHandler = [...existing, enter];
  });

  const done = async (request: FastifyRequest): Promise<void> => {
    request.projectWriteRelease?.();
  };
  app.addHook("onResponse", done);
  app.addHook("onRequestAbort", done);
}
