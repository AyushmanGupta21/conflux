import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  authRefreshTokenHistory,
  authSessions,
  memberships,
  newId,
  organizations,
  userIdentities,
  users,
  withTenantTx,
  type Database,
  type MemberRole,
} from "@conflux/db";
import { ApiError } from "../errors";
import type { VerifiedIdentity } from "./identityProvider";
import { hashToken, newRefreshToken } from "./tokens";

/**
 * CONFLUX sessions (security.md #9-#17, plan §5): device-bound, revocable, with
 * refresh-token rotation and family revocation on reuse.
 */
export interface DeviceInfo {
  deviceId: string;
  deviceName?: string | undefined;
  clientVersion?: string | undefined;
}

export interface SessionUser {
  id: string;
  email: string;
  display_name: string;
  avatar_url: string | null;
}

export interface SessionOrganization {
  id: string;
  name: string;
  slug: string;
  role: MemberRole;
}

export interface IssuedSession {
  sessionId: string;
  refreshToken: string;
  user: SessionUser;
  organizations: SessionOrganization[];
}

export interface RevocationStore {
  /** Marks a session revoked for at least `ttlSeconds` (the access-token lifetime). */
  markRevoked(sessionId: string, ttlSeconds: number): Promise<void>;
  /** `true`/`false` when known, `null` when the store cannot answer (fall back to the database). */
  isRevoked(sessionId: string): Promise<boolean | null>;
}

export interface AuditSink {
  (event: {
    action: string;
    status: "success" | "denied" | "failure";
    actorId: string;
    resourceId?: string | undefined;
    requestId?: string | undefined;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
}

export interface SessionServiceOptions {
  db: Database;
  revocations: RevocationStore;
  audit: AuditSink;
  accessTtlSeconds: number;
  refreshIdleDays: number;
  refreshAbsoluteDays: number;
  now?: () => Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export class SessionService {
  public constructor(private readonly options: SessionServiceOptions) {}

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  /** Signs a user in from a verified IdP identity, provisioning them on first login. */
  public async signIn(identity: VerifiedIdentity, device: DeviceInfo, requestId?: string): Promise<IssuedSession> {
    const { db } = this.options;
    const now = this.now();

    const existing = await db
      .select({ userId: userIdentities.userId, identityId: userIdentities.id })
      .from(userIdentities)
      .where(and(eq(userIdentities.issuer, identity.issuer), eq(userIdentities.subject, identity.subject)))
      .limit(1);

    let userId: string;
    if (existing[0]) {
      userId = existing[0].userId;
      const [user] = await db.select({ status: users.status }).from(users).where(eq(users.id, userId));
      if (!user || user.status !== "active") {
        await this.options.audit({ action: "auth.login", status: "denied", actorId: userId, requestId, metadata: { reason: "user_inactive" } });
        throw new ApiError("FORBIDDEN", "This account is not active.");
      }
      await db.update(userIdentities).set({ lastLoginAt: now }).where(eq(userIdentities.id, existing[0].identityId));
    } else {
      userId = await this.provision(identity, now);
    }

    const refresh = newRefreshToken();
    const sessionId = newId("session");
    await db.insert(authSessions).values({
      id: sessionId,
      userId,
      deviceId: device.deviceId,
      deviceName: device.deviceName ?? null,
      clientVersion: device.clientVersion ?? null,
      refreshTokenHash: refresh.hash,
      tokenFamilyId: randomBytes(12).toString("base64url"),
      createdAt: now,
      lastSeenAt: now,
      idleExpiresAt: new Date(now.getTime() + this.options.refreshIdleDays * DAY_MS),
      expiresAt: new Date(now.getTime() + this.options.refreshAbsoluteDays * DAY_MS),
    });
    await db.update(users).set({ lastLoginAt: now, updatedAt: now }).where(eq(users.id, userId));
    await this.options.audit({
      action: "auth.login",
      status: "success",
      actorId: userId,
      resourceId: sessionId,
      requestId,
      metadata: { issuer: identity.issuer, device_name: device.deviceName ?? null, client_version: device.clientVersion ?? null },
    });

    return { sessionId, refreshToken: refresh.token, ...(await this.profile(userId)) };
  }

  /** Rotates a refresh token. Reusing an already-rotated token revokes the session (security.md #14). */
  public async refresh(refreshToken: string, deviceId: string, requestId?: string): Promise<IssuedSession> {
    const { db } = this.options;
    const now = this.now();
    const hash = hashToken(refreshToken);

    const result = await db.transaction(async (tx) => {
      const [session] = await tx
        .select()
        .from(authSessions)
        .where(eq(authSessions.refreshTokenHash, hash))
        .for("update")
        .limit(1);

      if (!session) {
        const [reused] = await tx.select().from(authRefreshTokenHistory).where(eq(authRefreshTokenHistory.tokenHash, hash)).limit(1);
        if (reused) return { kind: "reuse" as const, sessionId: reused.sessionId };
        return { kind: "unknown" as const };
      }
      if (session.revokedAt) return { kind: "revoked" as const, sessionId: session.id, userId: session.userId };
      if (session.deviceId !== deviceId) return { kind: "device_mismatch" as const, sessionId: session.id, userId: session.userId };
      if (session.expiresAt <= now || session.idleExpiresAt <= now) {
        return { kind: "expired" as const, sessionId: session.id, userId: session.userId };
      }

      const next = newRefreshToken();
      await tx.insert(authRefreshTokenHistory).values({ tokenHash: hash, sessionId: session.id, rotatedAt: now });
      await tx
        .update(authSessions)
        .set({
          refreshTokenHash: next.hash,
          lastSeenAt: now,
          idleExpiresAt: new Date(Math.min(now.getTime() + this.options.refreshIdleDays * DAY_MS, session.expiresAt.getTime())),
        })
        .where(eq(authSessions.id, session.id));
      return { kind: "ok" as const, sessionId: session.id, userId: session.userId, refreshToken: next.token };
    });

    switch (result.kind) {
      case "ok":
        return { sessionId: result.sessionId, refreshToken: result.refreshToken, ...(await this.profile(result.userId)) };
      case "reuse":
      case "device_mismatch": {
        const reason = result.kind === "reuse" ? "refresh_token_reuse" : "device_mismatch";
        const owner = await this.revoke(result.sessionId, reason);
        await this.options.audit({
          action: "auth.refresh",
          status: "denied",
          actorId: owner ?? "unknown",
          resourceId: result.sessionId,
          requestId,
          metadata: { reason },
        });
        throw new ApiError("AUTH_EXPIRED");
      }
      case "expired":
        await this.revoke(result.sessionId, "expired");
        throw new ApiError("AUTH_EXPIRED");
      default:
        throw new ApiError("AUTH_EXPIRED");
    }
  }

  /** Revokes a session; returns its user id (or null when unknown). Idempotent. */
  public async revoke(sessionId: string, reason: string): Promise<string | null> {
    const now = this.now();
    const [row] = await this.options.db
      .update(authSessions)
      .set({ revokedAt: sql`coalesce(${authSessions.revokedAt}, ${now})`, revokedReason: sql`coalesce(${authSessions.revokedReason}, ${reason})` })
      .where(eq(authSessions.id, sessionId))
      .returning({ userId: authSessions.userId });
    await this.options.revocations.markRevoked(sessionId, this.options.accessTtlSeconds).catch(() => undefined);
    return row?.userId ?? null;
  }

  /** Revokes one of the caller's own sessions (another device). */
  public async revokeOwn(userId: string, sessionId: string, requestId?: string): Promise<void> {
    const [row] = await this.options.db
      .select({ id: authSessions.id })
      .from(authSessions)
      .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId)))
      .limit(1);
    if (!row) throw new ApiError("NOT_FOUND");
    await this.revoke(sessionId, "revoked_by_user");
    await this.options.audit({ action: "auth.session.revoked", status: "success", actorId: userId, resourceId: sessionId, requestId });
  }

  public async listOwn(userId: string) {
    const now = this.now();
    const rows = await this.options.db
      .select()
      .from(authSessions)
      .where(and(eq(authSessions.userId, userId), isNull(authSessions.revokedAt)))
      .orderBy(desc(authSessions.lastSeenAt));
    return rows.filter((r) => r.expiresAt > now && r.idleExpiresAt > now);
  }

  /** Access-token gate: revoked sessions stop working within one request, not one token lifetime. */
  public async isActive(sessionId: string): Promise<boolean> {
    const cached = await this.options.revocations.isRevoked(sessionId).catch(() => null);
    if (cached === true) return false;
    const [row] = await this.options.db
      .select({ revokedAt: authSessions.revokedAt, expiresAt: authSessions.expiresAt })
      .from(authSessions)
      .where(eq(authSessions.id, sessionId))
      .limit(1);
    return Boolean(row && !row.revokedAt && row.expiresAt > this.now());
  }

  public async profile(userId: string): Promise<{ user: SessionUser; organizations: SessionOrganization[] }> {
    const { db } = this.options;
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!user) throw new ApiError("AUTH_REQUIRED");
    const orgs = await this.organizationsFor(userId);
    return {
      user: { id: user.id, email: user.email, display_name: user.displayName, avatar_url: user.avatarUrl },
      organizations: orgs,
    };
  }

  /** Active org memberships for a user (RLS: own membership rows are visible by `app.user_id`). */
  public async organizationsFor(userId: string): Promise<SessionOrganization[]> {
    const { db } = this.options;
    const mine = await withTenantTx(db, { orgIds: [], userId }, (tx) =>
      tx
        .select({ organizationId: memberships.organizationId, role: memberships.role })
        .from(memberships)
        .where(and(eq(memberships.userId, userId), eq(memberships.status, "active"))),
    );
    if (mine.length === 0) return [];
    const orgIds = mine.map((m) => m.organizationId);
    const orgs = await withTenantTx(db, { orgIds, userId }, (tx) =>
      tx.select().from(organizations).where(inArray(organizations.id, orgIds)),
    );
    const roleByOrg = new Map(mine.map((m) => [m.organizationId, m.role]));
    return orgs
      .map((o) => ({ id: o.id, name: o.name, slug: o.slug, role: roleByOrg.get(o.id) ?? "member" }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private async provision(identity: VerifiedIdentity, now: Date): Promise<string> {
    if (!identity.email || !identity.emailVerified) {
      throw new ApiError("FORBIDDEN", "Your identity provider must supply a verified email address.");
    }
    const email = identity.email.toLowerCase();
    const { db } = this.options;
    // Never auto-link a new identity to an existing account by email (plan §9).
    const [clash] = await db.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = ${email}`).limit(1);
    if (clash) {
      throw new ApiError("CONFLICT", "An account with this email already exists. Ask an administrator to link your sign-in.");
    }

    const userId = newId("user");
    const orgId = newId("organization");
    const displayName = identity.name?.trim() || email.split("@")[0] || "CONFLUX user";
    const slugBase = (email.split("@")[0] ?? "workspace").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "workspace";

    // One transaction: a failed provisioning never leaves a half-created account.
    // First login gets a personal organization they own (plan §9).
    await withTenantTx(db, { orgIds: [orgId], userId }, async (tx) => {
      await tx.insert(users).values({ id: userId, email, displayName, createdAt: now, updatedAt: now, lastLoginAt: now });
      await tx.insert(userIdentities).values({
        id: newId("identity"),
        userId,
        issuer: identity.issuer,
        subject: identity.subject,
        email,
        createdAt: now,
        lastLoginAt: now,
      });
      await tx.insert(organizations).values({
        id: orgId,
        name: `${displayName}'s workspace`,
        slug: `${slugBase}-${orgId.slice(-6).toLowerCase()}`,
        createdAt: now,
        updatedAt: now,
      });
      await tx.insert(memberships).values({ organizationId: orgId, userId, role: "owner", createdAt: now, updatedAt: now });
    });
    return userId;
  }
}
