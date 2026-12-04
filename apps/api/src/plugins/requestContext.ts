import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { ulid } from "ulid";

/**
 * Request identification and trace propagation (docs/api.md #6, #116-#117).
 * Accepts a well-formed client `X-Request-Id`, otherwise mints `req_<ulid>`.
 * Continues a W3C `traceparent` when present, otherwise starts a new trace.
 */
declare module "fastify" {
  interface FastifyRequest {
    traceId: string;
    spanId: string;
  }
}

const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

export function genRequestId(req: { headers: Record<string, string | string[] | undefined> }): string {
  const header = req.headers["x-request-id"];
  const candidate = Array.isArray(header) ? header[0] : header;
  return candidate && REQUEST_ID_RE.test(candidate) ? candidate : `req_${ulid()}`;
}

export function parseTraceparent(value: string | undefined): { traceId: string } | null {
  if (!value) return null;
  const match = TRACEPARENT_RE.exec(value.trim());
  if (!match?.[1] || /^0+$/.test(match[1]) || /^0+$/.test(match[2] ?? "")) return null;
  return { traceId: match[1] };
}

export function registerRequestContext(app: FastifyInstance): void {
  app.decorateRequest("traceId", "");
  app.decorateRequest("spanId", "");

  app.addHook("onRequest", async (request: FastifyRequest, reply) => {
    const header = request.headers["traceparent"];
    const incoming = parseTraceparent(Array.isArray(header) ? header[0] : header);
    request.traceId = incoming?.traceId ?? randomBytes(16).toString("hex");
    request.spanId = randomBytes(8).toString("hex");
    reply.header("x-request-id", request.id);
    reply.header("traceparent", `00-${request.traceId}-${request.spanId}-01`);
  });
}
