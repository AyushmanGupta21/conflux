import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { ok } from "../envelope";
import { ApiError } from "../errors";
import type { IdentityProvider } from "./identityProvider";
import type { SessionService } from "./sessionService";
import type { AccessClaims, TokenSigner } from "./tokens";

declare module "fastify" {
  interface FastifyRequest {
    auth: AccessClaims | null;
  }
  interface FastifyInstance {
    authenticate: (request: FastifyRequest) => Promise<void>;
  }
}

export interface AuthDeps {
  identity: IdentityProvider;
  sessions: SessionService;
  tokens: TokenSigner;
  /** Rate limit for unauthenticated sign-in/refresh endpoints (security.md #134). */
  rateLimit?: { max: number; timeWindow: string } | undefined;
}

const deviceId = z.string().min(8).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

const createSessionBody = z.object({
  code: z.string().min(1).max(4096),
  code_verifier: z.string().min(43).max(128).regex(/^[A-Za-z0-9._~-]+$/),
  nonce: z.string().min(16).max(256),
  iss: z.string().url().optional(),
  device_id: deviceId,
  device_name: z.string().max(120).optional(),
  client_version: z.string().max(40).optional(),
});

const refreshBody = z.object({
  refresh_token: z.string().min(20).max(512),
  device_id: deviceId,
});

/**
 * Registers the `authenticate` gate (TASK-API-003) used by every protected route.
 * Bearer token → signature, issuer, audience, expiry → session still active.
 */
export function registerAuthentication(app: FastifyInstance, deps: Pick<AuthDeps, "sessions" | "tokens">): void {
  app.decorateRequest("auth", null);
  app.decorate("authenticate", async (request: FastifyRequest) => {
    const header = request.headers.authorization;
    if (!header || !/^Bearer\s+\S+$/i.test(header)) throw new ApiError("AUTH_REQUIRED");
    const claims = await deps.tokens.verify(header.replace(/^Bearer\s+/i, ""));
    if (!(await deps.sessions.isActive(claims.sessionId))) throw new ApiError("AUTH_EXPIRED");
    request.auth = claims;
  });
}

export function requireAuth(request: FastifyRequest): AccessClaims {
  if (!request.auth) throw new ApiError("AUTH_REQUIRED");
  return request.auth;
}

/** `/api/v1/auth/*` and `/api/v1/me` (TASK-AUTH-001..007, plan §5). */
export function authRoutes(deps: AuthDeps) {
  return async (api: FastifyInstance): Promise<void> => {
    const r = api.withTypeProvider<ZodTypeProvider>();
    const limited = deps.rateLimit ? { config: { rateLimit: deps.rateLimit } } : {};

    r.get("/auth/config", async (request, reply) => ok(request, reply, await deps.identity.publicConfig()));

    r.post("/auth/sessions", { schema: { body: createSessionBody }, ...limited }, async (request, reply) => {
      const b = request.body;
      const identity = await deps.identity.exchangeCode({ code: b.code, codeVerifier: b.code_verifier, nonce: b.nonce, iss: b.iss });
      const session = await deps.sessions.signIn(
        identity,
        { deviceId: b.device_id, deviceName: b.device_name, clientVersion: b.client_version },
        request.id,
      );
      const access = await deps.tokens.sign({ userId: session.user.id, sessionId: session.sessionId, deviceId: b.device_id });
      return ok(request, reply, sessionResponse(session, access), { status: 201 });
    });

    r.post("/auth/sessions/refresh", { schema: { body: refreshBody }, ...limited }, async (request, reply) => {
      const session = await deps.sessions.refresh(request.body.refresh_token, request.body.device_id, request.id);
      const access = await deps.tokens.sign({ userId: session.user.id, sessionId: session.sessionId, deviceId: request.body.device_id });
      return ok(request, reply, sessionResponse(session, access));
    });

    r.delete("/auth/sessions/current", { preHandler: api.authenticate }, async (request, reply) => {
      const auth = requireAuth(request);
      await deps.sessions.revoke(auth.sessionId, "signed_out");
      return ok(request, reply, { revoked: true });
    });

    r.get("/auth/sessions", { preHandler: api.authenticate }, async (request, reply) => {
      const auth = requireAuth(request);
      const rows = await deps.sessions.listOwn(auth.userId);
      return ok(
        request,
        reply,
        rows.map((s) => ({
          id: s.id,
          device_name: s.deviceName,
          client_version: s.clientVersion,
          created_at: s.createdAt.toISOString(),
          last_seen_at: s.lastSeenAt.toISOString(),
          current: s.id === auth.sessionId,
        })),
      );
    });

    r.delete(
      "/auth/sessions/:sessionId",
      { preHandler: api.authenticate, schema: { params: z.object({ sessionId: z.string().regex(/^ses_[0-9A-Z]{26}$/) }) } },
      async (request, reply) => {
        const auth = requireAuth(request);
        await deps.sessions.revokeOwn(auth.userId, request.params.sessionId, request.id);
        return ok(request, reply, { revoked: true });
      },
    );

    r.get("/me", { preHandler: api.authenticate }, async (request, reply) => {
      const auth = requireAuth(request);
      const profile = await deps.sessions.profile(auth.userId);
      return ok(request, reply, { ...profile, session_id: auth.sessionId });
    });
  };
}

function sessionResponse(
  session: Awaited<ReturnType<SessionService["signIn"]>>,
  access: { token: string; expiresIn: number },
) {
  return {
    access_token: access.token,
    token_type: "Bearer",
    expires_in: access.expiresIn,
    refresh_token: session.refreshToken,
    session_id: session.sessionId,
    user: session.user,
    organizations: session.organizations,
  };
}
