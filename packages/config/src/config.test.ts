import { describe, expect, it } from "vitest";
import { ConfigError, LOCAL_DEV_ENV, isLoopbackHost, loadServerConfig, parseNatsServers } from "./index";

describe("loadServerConfig", () => {
  it("applies defaults for local development", () => {
    const cfg = loadServerConfig({ ...LOCAL_DEV_ENV });
    expect(cfg).toMatchObject({ NODE_ENV: "development", API_PORT: 4000, AUTH_ACCESS_TOKEN_TTL_SECONDS: 900, CORS_ALLOWED_ORIGINS: [] });
  });

  it("fails fast without a database url and names the variable", () => {
    expect(() => loadServerConfig({})).toThrow(ConfigError);
    expect(() => loadServerConfig({})).toThrow(/DATABASE_URL/);
  });

  it("never echoes secret values in errors", () => {
    try {
      loadServerConfig({ ...LOCAL_DEV_ENV, NODE_ENV: "production", AUTH_SIGNING_JWK: "super-secret-key", OIDC_ISSUER: "http://idp.local" });
      throw new Error("expected failure");
    } catch (error) {
      expect(String(error)).not.toContain("super-secret-key");
      expect(String(error)).toMatch(/OIDC_ISSUER: must use https/);
    }
  });

  it("requires signing key, OIDC and https origins in production", () => {
    expect(() => loadServerConfig({ ...LOCAL_DEV_ENV, NODE_ENV: "production", OIDC_ISSUER: "https://auth.example.com" })).toThrow(
      /AUTH_SIGNING_JWK/,
    );
    expect(() =>
      loadServerConfig({
        ...LOCAL_DEV_ENV,
        NODE_ENV: "production",
        OIDC_ISSUER: "https://auth.example.com",
        AUTH_SIGNING_JWK: "{}",
        CORS_ALLOWED_ORIGINS: "*",
      }),
    ).toThrow(/insecure origin/);
  });

  it("parses comma separated origins", () => {
    expect(loadServerConfig({ ...LOCAL_DEV_ENV, CORS_ALLOWED_ORIGINS: "http://a.test, http://b.test" }).CORS_ALLOWED_ORIGINS).toEqual([
      "http://a.test",
      "http://b.test",
    ]);
  });

  describe("NATS client authentication", () => {
    // Built at runtime so secret scanners do not flag test values.
    const secret = ["nats", "test", "pw", String(Date.now())].join("-");
    const prod = { ...LOCAL_DEV_ENV, NODE_ENV: "production", OIDC_ISSUER: "https://auth.example.com", AUTH_SIGNING_JWK: "{}" };

    it("refuses an unauthenticated non-loopback NATS in production and names the fix", () => {
      expect(() => loadServerConfig({ ...prod, NATS_URL: "nats://nats:4222" })).toThrow(/NATS_URL: a non-loopback NATS needs client authentication/);
      expect(() => loadServerConfig({ ...prod, NATS_URL: "nats://127.0.0.1:4222,nats://10.0.0.9:4222" })).toThrow(/NATS_URL/);
    });

    it("allows loopback, credentials, a client certificate or the explicit opt-out in production", () => {
      for (const url of ["nats://127.0.0.1:4222", "nats://localhost:4222", "nats://[::1]:4222", "127.0.0.1:4222"]) {
        expect(loadServerConfig({ ...prod, NATS_URL: url }).NATS_URL).toBe(url);
      }
      expect(loadServerConfig({ ...prod, NATS_URL: "nats://nats:4222", NATS_USER: "conflux-api", NATS_PASSWORD: secret }).NATS_USER).toBe("conflux-api");
      expect(loadServerConfig({ ...prod, NATS_URL: "tls://nats:4222", NATS_TOKEN: secret }).NATS_TOKEN).toBe(secret);
      expect(loadServerConfig({ ...prod, NATS_URL: "tls://nats:4222", NATS_TLS_CERT: "/run/secrets/c.pem", NATS_TLS_KEY: "/run/secrets/k.pem" }).NATS_TLS_KEY).toBe(
        "/run/secrets/k.pem",
      );
      expect(loadServerConfig({ ...prod, NATS_URL: "nats://nats:4222", NATS_ALLOW_UNAUTHENTICATED: "true" }).NATS_ALLOW_UNAUTHENTICATED).toBe(true);
    });

    it("keeps development unauthenticated and treats empty compose values as unset", () => {
      const cfg = loadServerConfig({ ...LOCAL_DEV_ENV, NATS_URL: "nats://nats:4222", NATS_USER: "", NATS_PASSWORD: "", NATS_TOKEN: "", METRICS_TOKEN: "" });
      expect(cfg.NATS_USER).toBeUndefined();
      expect(cfg.NATS_TOKEN).toBeUndefined();
      expect(cfg.METRICS_TOKEN).toBeUndefined();
    });

    it("rejects half-configured or conflicting credentials in every environment", () => {
      expect(() => loadServerConfig({ ...LOCAL_DEV_ENV, NATS_USER: "conflux-api" })).toThrow(/NATS_USER and NATS_PASSWORD must be set together/);
      expect(() => loadServerConfig({ ...LOCAL_DEV_ENV, NATS_USER: "u", NATS_PASSWORD: secret, NATS_TOKEN: secret })).toThrow(/NATS_TOKEN: use either/);
      expect(() => loadServerConfig({ ...LOCAL_DEV_ENV, NATS_TLS_CERT: "/c.pem" })).toThrow(/NATS_TLS_CERT and NATS_TLS_KEY/);
      expect(() => loadServerConfig({ ...LOCAL_DEV_ENV, NATS_URL: "http://nats:4222" })).toThrow(/NATS_URL: must be a comma-separated list/);
    });

    it("refuses credentials embedded in NATS_URL without echoing them", () => {
      try {
        loadServerConfig({ ...LOCAL_DEV_ENV, NATS_URL: `nats://conflux:${secret}@nats:4222` });
        throw new Error("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        expect(String(error)).toMatch(/NATS_URL: must not contain credentials/);
        expect(String(error)).not.toContain(secret);
      }
    });

    it("never echoes NATS secrets in production errors", () => {
      try {
        loadServerConfig({ ...prod, NATS_URL: "nats://nats:4222", NATS_PASSWORD: secret });
        throw new Error("expected failure");
      } catch (error) {
        expect(String(error)).toMatch(/NATS_USER/);
        expect(String(error)).not.toContain(secret);
      }
    });

    it("parses server lists and recognises loopback hosts", () => {
      expect(parseNatsServers("nats://a:4222, tls://b:4222").map((s) => s && [s.scheme, s.hostname])).toEqual([
        ["nats", "a"],
        ["tls", "b"],
      ]);
      expect(isLoopbackHost("127.0.0.53")).toBe(true);
      expect(isLoopbackHost("127.example.com")).toBe(false);
      expect(isLoopbackHost("10.0.0.1")).toBe(false);
    });
  });

  it("requires a long METRICS_TOKEN when set", () => {
    expect(() => loadServerConfig({ ...LOCAL_DEV_ENV, METRICS_TOKEN: "short" })).toThrow(/METRICS_TOKEN: must be at least 32 characters/);
    expect(loadServerConfig({ ...LOCAL_DEV_ENV, METRICS_TOKEN: "x".repeat(32) }).METRICS_TOKEN).toHaveLength(32);
  });

  it("treats an empty OIDC_CLIENT_SECRET (public client via compose) as unset", () => {
    expect(loadServerConfig({ ...LOCAL_DEV_ENV, OIDC_CLIENT_SECRET: "" }).OIDC_CLIENT_SECRET).toBeUndefined();
    expect(loadServerConfig({ ...LOCAL_DEV_ENV, OIDC_CLIENT_SECRET: "s".repeat(12) }).OIDC_CLIENT_SECRET).toBe("s".repeat(12));
  });
});
