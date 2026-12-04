import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import * as oidc from "openid-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { auditLogs, createDb, type DbHandle } from "@conflux/db";
import { TEST_APP_URL, resetTestDatabase } from "@conflux/db/testing";
import { buildApp } from "../app";
import { authRoutes } from "./authRoutes";
import { createOidcProvider } from "./identityProvider";
import { SessionService } from "./sessionService";
import { dbAuditSink, memoryRevocationStore } from "./stores";
import { createTokenSigner } from "./tokens";

/**
 * TASK-AUTH-001..007 against the real local Keycloak (infra/compose): the browser leg
 * is driven over HTTP exactly as a user's browser would submit the login form.
 */
const ISSUER = process.env["CONFLUX_TEST_OIDC_ISSUER"] ?? "http://127.0.0.1:8080/realms/conflux";
const CLIENT_ID = "conflux-desktop";
const REDIRECT_URI = "conflux://auth/callback";
const DEVICE = "device-test-0001";

// Each test performs real browser-style logins against Keycloak, which is slow on a cold start.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let db: DbHandle;
let app: FastifyInstance;

beforeAll(async () => {
  await resetTestDatabase();
  db = createDb(TEST_APP_URL, { max: 4 });
  const tokens = await createTokenSigner({ audience: "conflux-api", ttlSeconds: 900 });
  const sessions = new SessionService({
    db: db.db,
    revocations: memoryRevocationStore(),
    audit: dbAuditSink(db.db),
    accessTtlSeconds: 900,
    refreshIdleDays: 14,
    refreshAbsoluteDays: 30,
  });
  const identity = createOidcProvider({
    issuer: ISSUER,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    scopes: "openid profile email",
    allowInsecure: true,
  });
  app = await buildApp({
    config: { NODE_ENV: "test", LOG_LEVEL: "silent", SERVICE_VERSION: "test", CORS_ALLOWED_ORIGINS: [] },
    auth: { sessions, tokens },
    routes: [authRoutes({ identity, sessions, tokens })],
  });
});

afterAll(async () => {
  await app?.close();
  await db?.close();
});

interface Pkce {
  verifier: string;
  nonce: string;
  state: string;
}

/** Desktop leg: build the authorize URL from /auth/config (PKCE S256 + state + nonce). */
async function authorizeUrl(): Promise<{ url: string; pkce: Pkce }> {
  const res = await app.inject({ method: "GET", url: "/api/v1/auth/config" });
  expect(res.statusCode).toBe(200);
  const cfg = res.json().data as { authorization_endpoint: string; client_id: string; redirect_uri: string; scopes: string };
  const pkce = { verifier: oidc.randomPKCECodeVerifier(), nonce: oidc.randomNonce(), state: oidc.randomState() };
  const url = new URL(cfg.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: cfg.client_id,
    redirect_uri: cfg.redirect_uri,
    scope: cfg.scopes,
    state: pkce.state,
    nonce: pkce.nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(pkce.verifier),
    code_challenge_method: "S256",
  }).toString();
  return { url: url.toString(), pkce };
}

/** Browser leg: submit Keycloak's login form and capture the redirect to the app. */
async function browserLogin(url: string, username: string, password: string): Promise<URL> {
  const page = await fetch(url, { redirect: "manual" });
  const cookies = page.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const html = await page.text();
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html)?.[1];
  if (!action) throw new Error("Keycloak login form not found");
  const post = await fetch(action.replace(/&amp;/g, "&"), {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookies },
    body: new URLSearchParams({ username, password, credentialId: "" }).toString(),
  });
  const location = post.headers.get("location");
  if (!location?.startsWith(REDIRECT_URI)) {
    const body = await post.text();
    const title = /<title>([^<]*)<\/title>/.exec(body)?.[1] ?? "";
    const feedback = /class="[^"]*(?:kc-feedback-text|pf-m-danger|alert)[^"]*"[^>]*>([^<]{3,200})</.exec(body)?.[1] ?? "";
    throw new Error(`unexpected login result ${post.status} ${title} ${feedback}`.trim());
  }
  return new URL(location);
}

async function signIn(username = "alice", password = "alice-local-dev", device = DEVICE) {
  const { url, pkce } = await authorizeUrl();
  const callback = await browserLogin(url, username, password);
  expect(callback.searchParams.get("state")).toBe(pkce.state);
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/sessions",
    payload: {
      code: callback.searchParams.get("code"),
      code_verifier: pkce.verifier,
      nonce: pkce.nonce,
      iss: callback.searchParams.get("iss") ?? undefined,
      device_id: device,
      device_name: "Test laptop",
      client_version: "0.0.1",
    },
  });
  return { res, pkce, callback };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("browser sign-in with PKCE (TASK-AUTH-001/002/003)", () => {
  it("exchanges the code, provisions the user with a personal org, and issues a session", async () => {
    const { res } = await signIn();
    expect(res.statusCode).toBe(201);
    const body = res.json().data;
    expect(body).toMatchObject({
      token_type: "Bearer",
      expires_in: 900,
      user: { email: "alice@conflux.local", display_name: "Alice Developer" },
      organizations: [{ role: "owner" }],
    });
    expect(body.session_id).toMatch(/^ses_/);
    expect(body.refresh_token.length).toBeGreaterThan(40);

    const me = await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer(body.access_token) });
    expect(me.statusCode).toBe(200);
    expect(me.json().data).toMatchObject({ user: { email: "alice@conflux.local" }, session_id: body.session_id });
  });

  it("recognises a returning user instead of provisioning again", async () => {
    const first = (await signIn()).res.json().data;
    const second = (await signIn()).res.json().data;
    expect(second.user.id).toBe(first.user.id);
    expect(second.organizations).toEqual(first.organizations);
  });

  it("rejects a wrong nonce, a wrong verifier and a replayed code", async () => {
    const { url, pkce } = await authorizeUrl();
    const cb = await browserLogin(url, "alice", "alice-local-dev");
    const base = { code: cb.searchParams.get("code"), iss: cb.searchParams.get("iss") ?? undefined, device_id: DEVICE };
    const badNonce = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sessions",
      payload: { ...base, code_verifier: pkce.verifier, nonce: oidc.randomNonce() },
    });
    expect(badNonce.statusCode).toBe(401);
    expect(badNonce.json().error.code).toBe("AUTH_REQUIRED");

    // The code was consumed by the failed attempt; replaying it (even correctly) fails.
    const replay = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sessions",
      payload: { ...base, code_verifier: pkce.verifier, nonce: pkce.nonce },
    });
    expect(replay.statusCode).toBe(401);

    const fresh = await authorizeUrl();
    const cb2 = await browserLogin(fresh.url, "alice", "alice-local-dev");
    const badVerifier = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sessions",
      payload: {
        code: cb2.searchParams.get("code"),
        iss: cb2.searchParams.get("iss") ?? undefined,
        code_verifier: oidc.randomPKCECodeVerifier(),
        nonce: fresh.pkce.nonce,
        device_id: DEVICE,
      },
    });
    expect(badVerifier.statusCode).toBe(401);
  });

  it("never returns tokens for missing or malformed input", async () => {
    const res = await app.inject({ method: "POST", url: "/api/v1/auth/sessions", payload: { code: "x", device_id: DEVICE } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });
});

describe("refresh rotation and reuse detection (TASK-AUTH-004)", () => {
  it("rotates the refresh token and keeps the session", async () => {
    const s = (await signIn()).res.json().data;
    const r = await app.inject({ method: "POST", url: "/api/v1/auth/sessions/refresh", payload: { refresh_token: s.refresh_token, device_id: DEVICE } });
    expect(r.statusCode).toBe(200);
    const next = r.json().data;
    expect(next.session_id).toBe(s.session_id);
    expect(next.refresh_token).not.toBe(s.refresh_token);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer(next.access_token) })).statusCode).toBe(200);
  });

  it("revokes the whole session when a rotated token is reused", async () => {
    const s = (await signIn()).res.json().data;
    const r1 = await app.inject({ method: "POST", url: "/api/v1/auth/sessions/refresh", payload: { refresh_token: s.refresh_token, device_id: DEVICE } });
    const rotated = r1.json().data;
    const reuse = await app.inject({ method: "POST", url: "/api/v1/auth/sessions/refresh", payload: { refresh_token: s.refresh_token, device_id: DEVICE } });
    expect(reuse.statusCode).toBe(401);
    expect(reuse.json().error.code).toBe("AUTH_EXPIRED");
    // The legitimate holder is logged out too: the family is revoked.
    const legit = await app.inject({ method: "POST", url: "/api/v1/auth/sessions/refresh", payload: { refresh_token: rotated.refresh_token, device_id: DEVICE } });
    expect(legit.statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer(rotated.access_token) })).statusCode).toBe(401);

    const audit = await db.db.select().from(auditLogs).where(eq(auditLogs.resourceId, s.session_id));
    expect(audit.map((a) => [a.action, a.status])).toContainEqual(["auth.refresh", "denied"]);
    expect(JSON.stringify(audit)).not.toContain(s.refresh_token);
  });

  it("revokes when a refresh token is presented from another device", async () => {
    const s = (await signIn()).res.json().data;
    const stolen = await app.inject({
      method: "POST",
      url: "/api/v1/auth/sessions/refresh",
      payload: { refresh_token: s.refresh_token, device_id: "attacker-device-01" },
    });
    expect(stolen.statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer(s.access_token) })).statusCode).toBe(401);
  });
});

describe("logout and device sessions (TASK-AUTH-005/007)", () => {
  it("lists the user's devices and revokes another one", async () => {
    const laptop = (await signIn("bob", "bob-local-dev", "device-bob-laptop")).res.json().data;
    const desktop = (await signIn("bob", "bob-local-dev", "device-bob-desktop")).res.json().data;

    const list = await app.inject({ method: "GET", url: "/api/v1/auth/sessions", headers: bearer(laptop.access_token) });
    const sessions = list.json().data as Array<{ id: string; current: boolean }>;
    expect(sessions.map((x) => x.id)).toEqual(expect.arrayContaining([laptop.session_id, desktop.session_id]));
    expect(sessions.find((x) => x.id === laptop.session_id)?.current).toBe(true);

    const revoke = await app.inject({ method: "DELETE", url: `/api/v1/auth/sessions/${desktop.session_id}`, headers: bearer(laptop.access_token) });
    expect(revoke.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer(desktop.access_token) })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer(laptop.access_token) })).statusCode).toBe(200);
  });

  it("cannot revoke someone else's session", async () => {
    const alice = (await signIn()).res.json().data;
    const bob = (await signIn("bob", "bob-local-dev", "device-bob-laptop")).res.json().data;
    const res = await app.inject({ method: "DELETE", url: `/api/v1/auth/sessions/${bob.session_id}`, headers: bearer(alice.access_token) });
    expect(res.statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer(bob.access_token) })).statusCode).toBe(200);
  });

  it("signs out immediately", async () => {
    const s = (await signIn()).res.json().data;
    const out = await app.inject({ method: "DELETE", url: "/api/v1/auth/sessions/current", headers: bearer(s.access_token) });
    expect(out.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/api/v1/me", headers: bearer(s.access_token) })).json().error.code).toBe("AUTH_EXPIRED");
    const refresh = await app.inject({ method: "POST", url: "/api/v1/auth/sessions/refresh", payload: { refresh_token: s.refresh_token, device_id: DEVICE } });
    expect(refresh.statusCode).toBe(401);
  });
});
