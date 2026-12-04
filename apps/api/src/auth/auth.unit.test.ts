import { exportJWK, generateKeyPair, SignJWT } from "jose";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app";
import { ApiError } from "../errors";
import { authRoutes } from "./authRoutes";
import type { IdentityProvider } from "./identityProvider";
import type { SessionService } from "./sessionService";
import { createTokenSigner, hashToken, newRefreshToken, TOKEN_ISSUER } from "./tokens";

const config = { NODE_ENV: "test" as const, LOG_LEVEL: "silent" as const, SERVICE_VERSION: "t", CORS_ALLOWED_ORIGINS: [] as string[] };

describe("access tokens", () => {
  it("round-trips claims", async () => {
    const signer = await createTokenSigner({ audience: "conflux-api", ttlSeconds: 900 });
    const { token, expiresIn } = await signer.sign({ userId: "usr_1", sessionId: "ses_1", deviceId: "dev-1" });
    expect(expiresIn).toBe(900);
    expect(await signer.verify(token)).toEqual({ userId: "usr_1", sessionId: "ses_1", deviceId: "dev-1" });
  });

  it("loads a configured P-256 key and rejects other key types", async () => {
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const jwk = JSON.stringify({ ...(await exportJWK(privateKey)), kid: "k1" });
    const signer = await createTokenSigner({ audience: "a", ttlSeconds: 60, privateJwk: jwk });
    const { token } = await signer.sign({ userId: "u", sessionId: "s", deviceId: "device-1" });
    expect((await signer.verify(token)).userId).toBe("u");
    await expect(createTokenSigner({ audience: "a", ttlSeconds: 60, privateJwk: JSON.stringify({ kty: "oct", k: "x" }) })).rejects.toThrow(/P-256/);
  });

  it("rejects tokens from another key, audience or issuer, and expired tokens", async () => {
    const signer = await createTokenSigner({ audience: "conflux-api", ttlSeconds: 900 });
    const other = await createTokenSigner({ audience: "conflux-api", ttlSeconds: 900 });
    const foreign = (await other.sign({ userId: "u", sessionId: "s", deviceId: "device-1" })).token;
    await expect(signer.verify(foreign)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });

    const wrongAud = await createTokenSigner({ audience: "someone-else", ttlSeconds: 900 });
    await expect(wrongAud.verify((await signer.sign({ userId: "u", sessionId: "s", deviceId: "device-1" })).token)).rejects.toBeInstanceOf(ApiError);

    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const jwk = JSON.stringify(await exportJWK(privateKey));
    const s2 = await createTokenSigner({ audience: "conflux-api", ttlSeconds: 900, privateJwk: jwk });
    const expired = await new SignJWT({ sid: "s", did: "d" })
      .setProtectedHeader({ alg: "ES256", typ: "at+jwt" })
      .setIssuer(TOKEN_ISSUER)
      .setAudience("conflux-api")
      .setSubject("u")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 600)
      .sign(privateKey);
    await expect(s2.verify(expired)).rejects.toMatchObject({ code: "AUTH_EXPIRED" });
    await expect(s2.verify("not.a.jwt")).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  });

  it("stores only refresh token hashes", () => {
    const { token, hash } = newRefreshToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hash).toBe(hashToken(token));
    expect(hash).not.toContain(token);
  });
});

describe("authenticate gate and rate limits", () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function make(active = true): Promise<{ app: FastifyInstance; token: string }> {
    const tokens = await createTokenSigner({ audience: "conflux-api", ttlSeconds: 900 });
    const sessions = {
      isActive: async () => active,
      profile: async () => ({ user: { id: "usr_1", email: "a@b.c", display_name: "A", avatar_url: null }, organizations: [] }),
    } as unknown as SessionService;
    const identity: IdentityProvider = {
      publicConfig: async () => {
        throw new ApiError("SERVER_UNAVAILABLE");
      },
      exchangeCode: async () => {
        throw new ApiError("AUTH_REQUIRED");
      },
    };
    app = await buildApp({
      config,
      auth: { sessions, tokens },
      routes: [authRoutes({ identity, sessions, tokens, rateLimit: { max: 2, timeWindow: "1 minute" } })],
    });
    const { token } = await tokens.sign({ userId: "usr_1", sessionId: "ses_1", deviceId: "device-1" });
    return { app, token };
  }

  it("requires a bearer token", async () => {
    const { app: a } = await make();
    const res = await a.inject({ method: "GET", url: "/api/v1/me" });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("AUTH_REQUIRED");
    expect((await a.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: "Basic abc" } })).statusCode).toBe(401);
  });

  it("accepts a valid token for an active session", async () => {
    const { app: a, token } = await make();
    const res = await a.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.session_id).toBe("ses_1");
  });

  it("rejects a valid token whose session was revoked", async () => {
    const { app: a, token } = await make(false);
    const res = await a.inject({ method: "GET", url: "/api/v1/me", headers: { authorization: `Bearer ${token}` } });
    expect(res.json().error.code).toBe("AUTH_EXPIRED");
  });

  it("rate limits sign-in attempts with the error envelope", async () => {
    const { app: a } = await make();
    const payload = { refresh_token: "x".repeat(43), device_id: "device-test-01" };
    const codes: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      codes.push((await a.inject({ method: "POST", url: "/api/v1/auth/sessions/refresh", payload })).statusCode);
    }
    expect(codes[2]).toBe(429);
    const limited = await a.inject({ method: "POST", url: "/api/v1/auth/sessions/refresh", payload });
    expect(limited.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
  });

  it("reports an unavailable identity provider without details", async () => {
    const { app: a } = await make();
    const res = await a.inject({ method: "GET", url: "/api/v1/auth/config" });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("SERVER_UNAVAILABLE");
  });
});
