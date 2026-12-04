import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { loadServerConfig, LOCAL_DEV_ENV, type ServerConfig } from "@conflux/config";
import { buildApp } from "./app";

/**
 * TRUST_PROXY: the request IP (rate-limit key, logged client address) comes from
 * X-Forwarded-For only when the TCP peer is a trusted proxy; anyone else's header is ignored.
 */
let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function proxiedApp(trustProxy?: ServerConfig["TRUST_PROXY"]): Promise<FastifyInstance> {
  app = await buildApp({
    config: { NODE_ENV: "test", LOG_LEVEL: "silent", SERVICE_VERSION: "test", CORS_ALLOWED_ORIGINS: [], ...(trustProxy === undefined ? {} : { TRUST_PROXY: trustProxy }) },
    routes: [
      (api) => {
        api.get("/ip", async (request) => ({ ip: request.ip }));
        // Rate-limited like sign-in / refresh (keyed by request.ip).
        api.post("/limited", { config: { rateLimit: { max: 2, timeWindow: "1 minute" } } }, async () => ({ ok: true }));
      },
    ],
  });
  return app;
}

const PROXY = "10.0.0.5";
const STRANGER = "198.51.100.7";

async function ipOf(a: FastifyInstance, remoteAddress: string, forwardedFor?: string): Promise<string> {
  const res = await a.inject({ method: "GET", url: "/api/v1/ip", remoteAddress, headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {} });
  return res.json().ip as string;
}

async function limitedStatus(a: FastifyInstance, remoteAddress: string, forwardedFor?: string): Promise<number> {
  const res = await a.inject({ method: "POST", url: "/api/v1/limited", remoteAddress, headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {} });
  return res.statusCode;
}

describe("TRUST_PROXY", () => {
  it("ignores X-Forwarded-For by default (no proxy trusted)", async () => {
    const a = await proxiedApp();
    expect(await ipOf(a, STRANGER, "203.0.113.9")).toBe(STRANGER);
    expect(await ipOf(a, PROXY, "203.0.113.9")).toBe(PROXY);
  });

  it("uses the forwarded client address only from a trusted proxy address/range", async () => {
    const a = await proxiedApp(["10.0.0.0/8"]);
    expect(await ipOf(a, PROXY, "203.0.113.9")).toBe("203.0.113.9");
    // A client spoofing the header directly is seen as itself.
    expect(await ipOf(a, STRANGER, "203.0.113.9")).toBe(STRANGER);
    // A client-supplied chain through the proxy: only the hop the proxy appended counts.
    expect(await ipOf(a, PROXY, "1.2.3.4, 203.0.113.9")).toBe("203.0.113.9");
  });

  it("rate-limits each client behind the proxy separately, and spoofers by their own address", async () => {
    const a = await proxiedApp(["10.0.0.0/8"]);
    // Two clients behind the load balancer do not share one bucket.
    expect(await limitedStatus(a, PROXY, "203.0.113.1")).toBe(200);
    expect(await limitedStatus(a, PROXY, "203.0.113.1")).toBe(200);
    expect(await limitedStatus(a, PROXY, "203.0.113.1")).toBe(429);
    expect(await limitedStatus(a, PROXY, "203.0.113.2")).toBe(200);
    // A direct client cannot dodge the limit by rotating X-Forwarded-For.
    expect(await limitedStatus(a, STRANGER, "192.0.2.1")).toBe(200);
    expect(await limitedStatus(a, STRANGER, "192.0.2.2")).toBe(200);
    expect(await limitedStatus(a, STRANGER, "192.0.2.3")).toBe(429);
  });
});

describe("TRUST_PROXY configuration", () => {
  const load = (extra: Record<string, string>) => loadServerConfig({ ...LOCAL_DEV_ENV, ...extra });
  const production = {
    NODE_ENV: "production",
    AUTH_SIGNING_JWK: "{}",
    OIDC_ISSUER: "https://auth.example.com",
    OIDC_CLIENT_ID: "conflux",
  };

  it("parses off and address lists", () => {
    expect(load({}).TRUST_PROXY).toBe(false);
    expect(load({ TRUST_PROXY: "false" }).TRUST_PROXY).toBe(false);
    expect(load({ TRUST_PROXY: "10.0.0.0/8, 192.168.1.10 ,fd00::/8" }).TRUST_PROXY).toEqual(["10.0.0.0/8", "192.168.1.10", "fd00::/8"]);
  });

  it("rejects malformed values without echoing them", () => {
    // Hop counts are refused: they cannot verify who the immediate peer is.
    for (const bad of ["0", "1", "2", "10.0.0.0/33", "not-an-ip", "10.0.0.1/8/1", "fd00::/129", "yes"]) {
      expect(() => load({ TRUST_PROXY: bad }), bad).toThrow(/TRUST_PROXY/);
    }
  });

  it("refuses trusting every peer in production unless explicitly allowed", () => {
    expect(() => load({ ...production, TRUST_PROXY: "true" })).toThrow(/TRUST_PROXY/);
    expect(load({ ...production, TRUST_PROXY: "true", TRUST_PROXY_ALLOW_ANY: "true" }).TRUST_PROXY).toBe(true);
    expect(load({ ...production, TRUST_PROXY: "10.0.0.0/8" }).TRUST_PROXY).toEqual(["10.0.0.0/8"]);
    expect(load({ TRUST_PROXY: "true" }).TRUST_PROXY).toBe(true);
  });
});
