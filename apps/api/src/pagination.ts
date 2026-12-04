import { z } from "zod";
import { ApiError } from "./errors";

/**
 * Cursor pagination (docs/api.md #107-#109). Lists sort by `created_at DESC, id DESC`;
 * the cursor is the last row's (created_at, id) encoded as opaque base64url, so pages
 * stay stable under concurrent inserts.
 */
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: z.string().max(200).optional(),
});

export interface CursorPosition {
  createdAt: Date;
  id: string;
}

const cursorPayload = z.tuple([z.string().datetime({ offset: true }), z.string().min(1).max(64).regex(/^[A-Za-z0-9_]+$/)]);

export function encodeCursor(position: CursorPosition): string {
  return Buffer.from(JSON.stringify([position.createdAt.toISOString(), position.id]), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string): CursorPosition {
  try {
    const parsed = cursorPayload.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return { createdAt: new Date(parsed[0]), id: parsed[1] };
  } catch {
    throw new ApiError("VALIDATION_ERROR", "The pagination cursor is invalid.", { field: "cursor" });
  }
}

/** Builds a page from `limit + 1` fetched rows. */
export function toPage<T extends { createdAt: Date; id: string }>(
  rows: T[],
  limit: number,
): { items: T[]; nextCursor: string | null } {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, nextCursor: rows.length > limit && last ? encodeCursor(last) : null };
}
