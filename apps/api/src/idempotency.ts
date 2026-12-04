import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { idempotencyKeys, type Tx } from "@conflux/db";
import { ApiError } from "./errors";

/**
 * Idempotent mutations (api.md #16, #110, database.md #21). The key row is written in
 * the same transaction as the mutation, so a retry after a lost response returns the
 * original result instead of creating a duplicate. Reusing a key for a different
 * request is `IDEMPOTENCY_REPLAY`.
 */
export const IDEMPOTENCY_TTL_DAYS = 7;
const KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

export function readIdempotencyKey(request: FastifyRequest, required: boolean): string | null {
  const header = request.headers["idempotency-key"];
  const key = Array.isArray(header) ? header[0] : header;
  if (!key) {
    if (required) throw new ApiError("VALIDATION_ERROR", "This request requires an Idempotency-Key header.", { header: "Idempotency-Key" });
    return null;
  }
  if (!KEY_RE.test(key)) throw new ApiError("VALIDATION_ERROR", "The Idempotency-Key header is invalid.", { header: "Idempotency-Key" });
  return key;
}

export function requestHash(method: string, url: string, body: unknown): string {
  return createHash("sha256").update(`${method} ${url}\n${JSON.stringify(body ?? null)}`).digest("hex");
}

export interface StoredResponse<T> {
  status: number;
  body: T;
}

/**
 * Runs `fn` at most once per (actor, key). Must be called inside the mutation transaction.
 *
 * The key is reserved *before* the mutation runs. A concurrent request with the same key
 * blocks on the reservation until the first transaction commits (then replays its stored
 * response) or rolls back (then proceeds itself) — so two requests can never both mutate.
 */
export async function withIdempotency<T>(
  tx: Tx,
  options: { actorId: string; key: string | null; organizationId?: string | null; hash: string },
  fn: () => Promise<StoredResponse<T>>,
): Promise<StoredResponse<T> & { replayed: boolean }> {
  if (!options.key) return { ...(await fn()), replayed: false };
  const match = and(eq(idempotencyKeys.actorId, options.actorId), eq(idempotencyKeys.key, options.key));

  // An expired key may be reused.
  await tx.delete(idempotencyKeys).where(and(match, sql`${idempotencyKeys.expiresAt} <= now()`));

  const reserved = await tx
    .insert(idempotencyKeys)
    .values({
      actorId: options.actorId,
      key: options.key,
      organizationId: options.organizationId ?? null,
      requestHash: options.hash,
      responseStatus: 0,
      responseBody: {},
      expiresAt: sql`now() + make_interval(days => ${IDEMPOTENCY_TTL_DAYS})` as unknown as Date,
    })
    .onConflictDoNothing()
    .returning({ key: idempotencyKeys.key });

  if (reserved.length === 0) {
    const [existing] = await tx.select().from(idempotencyKeys).where(match).limit(1);
    if (!existing) throw new ApiError("CONFLICT", "The request is already being processed. Retry shortly.");
    if (existing.requestHash !== options.hash) throw new ApiError("IDEMPOTENCY_REPLAY");
    return { status: existing.responseStatus, body: existing.responseBody as T, replayed: true };
  }

  const result = await fn();
  await tx
    .update(idempotencyKeys)
    .set({ responseStatus: result.status, responseBody: result.body as unknown })
    .where(match);
  return { ...result, replayed: false };
}
