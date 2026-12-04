import type { FastifyReply, FastifyRequest } from "fastify";

/** Success envelope (docs/api.md #5): `{ data, request_id, trace_id, next_cursor?, meta? }`. */
export function ok<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  data: T,
  extra: { status?: number; meta?: Record<string, unknown>; nextCursor?: string | null } = {},
) {
  const body: Record<string, unknown> = { data, request_id: request.id, trace_id: request.traceId };
  if (extra.nextCursor !== undefined) body["next_cursor"] = extra.nextCursor;
  if (extra.meta) body["meta"] = extra.meta;
  return reply.status(extra.status ?? 200).send(body);
}
