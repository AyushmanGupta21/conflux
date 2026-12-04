import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { chatMessages, newId, users, type Database, type Tx } from "@conflux/db";
import { requireProjectAccess, requireTenant, withTenant } from "../authz/access";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import { queueEvent } from "../events/eventStore";
import { readIdempotencyKey, requestHash, withIdempotency } from "../idempotency";
import { humanActor, projectParams } from "../agents/agentRoutes";

/**
 * Team chat (collaboration.md): the people of a shared project talk to each other.
 *
 * - One conversation per project, people only. Agents neither read nor write it, and desktops
 *   never hand it to a model, so a teammate's message is never an instruction to an agent.
 * - Every project member reads and writes it (`chat.read` / `chat.write`, role "member" and
 *   up); non-members get 404 as for every project route. The author is always the caller.
 * - Fanned out as `chat.message` with the message id and author only: the text stays in
 *   `chat_messages` (not in events, activity, logs or idempotency records), and desktops
 *   fetch it with the member's own access.
 * - Size- and rate-limited per member.
 */
export const MAX_CHAT_MESSAGE = 4000;
export const MAX_CHAT_MESSAGES_PER_MINUTE = 30;
export const CHAT_PAGE = 50;

type ChatRow = typeof chatMessages.$inferSelect;

const chatId = z.string().regex(/^cht_[0-9A-Z]{26}$/);

const sendBody = z.object({ body: z.string().trim().min(1).max(MAX_CHAT_MESSAGE) }).strict();

const listQuery = z
  .object({
    /** Older messages than this one (scrolling back). Omitted: the newest page. */
    before: chatId.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(CHAT_PAGE),
  })
  .strict();

/** Messages with their authors' names, oldest first. */
async function chatDtos(tx: Tx, rows: ChatRow[]) {
  const ids = [...new Set(rows.map((m) => m.authorUserId))];
  const people = ids.length ? await tx.select({ id: users.id, name: users.displayName }).from(users).where(inArray(users.id, ids)) : [];
  const nameOf = new Map(people.map((p) => [p.id, p.name]));
  return rows.map((m) => ({
    message_id: m.id,
    author: { user_id: m.authorUserId, name: nameOf.get(m.authorUserId) ?? null },
    body: m.body,
    created_at: m.createdAt.toISOString(),
  }));
}

/** One writer per member at a time, so the per-minute count cannot be raced past. */
async function lockAuthor(tx: Tx, projectId: string, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`chat:${projectId}:${userId}`}::text, 0))`);
}

export function chatRoutes(deps: { db: Database }) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const guard = { preHandler: [api.authenticate, api.resolveTenant] };
    const { db } = deps;

    // A page of the conversation, oldest first: the newest `limit`, or those before `before`.
    r.get("/projects/:projectId/chat", { ...guard, schema: { params: projectParams, querystring: listQuery } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const q = request.query;
      const data = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "chat.read");
        const filters = [eq(chatMessages.projectId, project.id)];
        if (q.before) filters.push(lt(chatMessages.id, q.before));
        const rows = await tx
          .select()
          .from(chatMessages)
          .where(and(...filters))
          .orderBy(desc(chatMessages.id))
          .limit(q.limit + 1);
        const hasMore = rows.length > q.limit;
        const page = rows.slice(0, q.limit).reverse();
        return { messages: await chatDtos(tx, page), has_more: hasMore };
      });
      return ok(request, reply, data);
    });

    r.post("/projects/:projectId/chat", { ...guard, schema: { params: projectParams, body: sendBody } }, async (request, reply) => {
      const tenant = requireTenant(request);
      const key = readIdempotencyKey(request, false);
      const body = request.body;
      const result = await withTenant(db, tenant, async (tx) => {
        const { project } = await requireProjectAccess(tx, tenant, request.params.projectId, "chat.write");
        if (project.status === "archived") throw new ApiError("CONFLICT", "The project is archived.");
        return withIdempotency(
          tx,
          // The hash covers the text so a reused key with other text is refused; the text itself is not stored there.
          { actorId: tenant.userId, key, organizationId: project.organizationId, hash: requestHash("POST", request.url, body) },
          async () => {
            await lockAuthor(tx, project.id, tenant.userId);
            const minuteAgo = new Date(Date.now() - 60_000);
            const [recent] = await tx
              .select({ n: sql<number>`count(*)::int` })
              .from(chatMessages)
              .where(and(eq(chatMessages.projectId, project.id), eq(chatMessages.authorUserId, tenant.userId), gte(chatMessages.createdAt, minuteAgo)));
            if ((recent?.n ?? 0) >= MAX_CHAT_MESSAGES_PER_MINUTE) {
              throw new ApiError("RATE_LIMITED", `At most ${MAX_CHAT_MESSAGES_PER_MINUTE} messages a minute.`, { limit: MAX_CHAT_MESSAGES_PER_MINUTE, window_seconds: 60 });
            }
            const [row] = await tx
              .insert(chatMessages)
              .values({ id: newId("chat"), organizationId: project.organizationId, projectId: project.id, authorUserId: tenant.userId, body: body.body })
              .returning();
            const [dto] = await chatDtos(tx, [row!]);
            await queueEvent(tx, {
              organizationId: project.organizationId,
              projectId: project.id,
              type: "chat.message",
              actor: humanActor(tenant),
              correlationId: request.id,
              payload: { message_id: row!.id, author_user_id: tenant.userId },
              activity: { resourceType: "chat_message", resourceId: row!.id, summary: `${dto!.author.name ?? "A teammate"} wrote in the team chat` },
            });
            return { status: 201, body: dto! };
          },
        );
      });
      if (result.replayed) reply.header("idempotent-replayed", "true");
      return ok(request, reply, result.body, { status: result.status });
    });
  };
}
