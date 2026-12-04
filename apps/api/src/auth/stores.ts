import { auditLogs, newId, type Database } from "@conflux/db";
import type { Redis } from "ioredis";
import type { AuditSink, RevocationStore } from "./sessionService";

const REVOKED_PREFIX = "cfx:revoked:sid:";

/** Shared with realtime nodes, which close sockets for revoked sessions (plan §5). */
export function redisRevocationStore(redis: Redis): RevocationStore {
  return {
    async markRevoked(sessionId, ttlSeconds) {
      await redis.set(`${REVOKED_PREFIX}${sessionId}`, "1", "EX", Math.max(60, ttlSeconds));
      await redis.publish("cfx:session-revoked", sessionId);
    },
    async isRevoked(sessionId) {
      try {
        return (await redis.get(`${REVOKED_PREFIX}${sessionId}`)) === "1" ? true : null;
      } catch {
        return null;
      }
    },
  };
}

export function memoryRevocationStore(): RevocationStore & { revoked: Set<string> } {
  const revoked = new Set<string>();
  return {
    revoked,
    async markRevoked(sessionId) {
      revoked.add(sessionId);
    },
    async isRevoked(sessionId) {
      return revoked.has(sessionId) ? true : null;
    },
  };
}

/** Security audit trail (api.md #118). Metadata never contains tokens or codes. */
export function dbAuditSink(db: Database): AuditSink {
  return async (event) => {
    await db.insert(auditLogs).values({
      id: newId("audit"),
      organizationId: null,
      actorType: "human",
      actorId: event.actorId,
      action: event.action,
      resourceType: "auth_session",
      resourceId: event.resourceId ?? null,
      status: event.status,
      requestId: event.requestId ?? null,
      metadata: event.metadata ?? {},
    });
  };
}
