import { isIP } from "node:net";
import { z } from "zod";

/**
 * Server configuration (docs/techstack.md #74, docs/security.md #74).
 * Every backend process validates its environment once at start-up and fails fast.
 * Identity-provider settings are plain OIDC so Keycloak (local) → WorkOS (production)
 * is an environment change only.
 */

const csv = z
  .string()
  .optional()
  .transform((v) =>
    (v ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

const port = z.coerce.number().int().min(1).max(65535);

/** An IP address or CIDR range (IPv4 or IPv6), e.g. `10.0.0.0/8`, `fd00::/8`, `203.0.113.7`. */
function isIpOrCidr(value: string): boolean {
  const [address, prefix, ...rest] = value.split("/");
  if (rest.length > 0 || !address) return false;
  const family = isIP(address);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^[0-9]{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/**
 * Which peers may set `X-Forwarded-For` (Fastify `trustProxy`): the request IP, the rate-limit
 * key and logged client addresses come from that header only when the TCP peer is trusted.
 *   unset | "false"       → trust nobody (direct exposure; today's behaviour)
 *   "10.0.0.0/8,fd00::/8" → trust exactly these proxy addresses / ranges
 *   "true"                → trust any peer; refused in production unless TRUST_PROXY_ALLOW_ANY=true
 * Hop counts are refused: they cannot check who the immediate peer is, so a client reaching
 * the API directly could still pick its own address (Fastify itself treats them as "trust
 * nobody"). List the load balancer's addresses instead.
 */
const trustProxy = z
  .string()
  .optional()
  .transform((raw, ctx): boolean | string[] => {
    const value = (raw ?? "").trim();
    if (value === "" || value === "false") return false;
    if (value === "true") return true;
    if (/^[0-9]+$/.test(value)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "hop counts cannot verify the proxy; list its IPs/CIDRs instead" });
      return z.NEVER;
    }
    const list = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const bad = list.filter((entry) => !isIpOrCidr(entry));
    if (bad.length > 0 || list.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be false, true, or a comma-separated list of IPs/CIDRs" });
      return z.NEVER;
    }
    return list;
  });

/** Unset and empty (compose `${VAR:-}`) both mean "not configured". */
const optionalString = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === "" ? undefined : v));

const flag = z
  .enum(["true", "false"])
  .default("false")
  .transform((v) => v === "true");

export interface NatsServerEntry {
  /** As written in NATS_URL, e.g. `nats://nats:4222`, `tls://nats.internal:4222`, `127.0.0.1:4222`. */
  url: string;
  scheme: "nats" | "tls" | null;
  hostname: string;
  hasUserInfo: boolean;
}

/** Splits NATS_URL (comma-separated server list) into entries; `null` for an unparsable entry. */
export function parseNatsServers(value: string): Array<NatsServerEntry | null> {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((url) => {
      const match = /^(?:([a-z]+):\/\/)?(.*)$/i.exec(url);
      const rawScheme = match?.[1]?.toLowerCase() ?? null;
      if (rawScheme !== null && rawScheme !== "nats" && rawScheme !== "tls") return null;
      try {
        const parsed = new URL(`nats://${match?.[2] ?? ""}`);
        const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
        if (!hostname) return null;
        return { url, scheme: rawScheme as NatsServerEntry["scheme"], hostname, hasUserInfo: parsed.username !== "" || parsed.password !== "" };
      } catch {
        return null;
      }
    });
}

/** `localhost`, 127.0.0.0/8 or ::1: traffic that never leaves the host. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  return isIP(host) === 4 && host.startsWith("127.");
}

export const serverConfigSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
    SERVICE_VERSION: z.string().default("0.0.1"),

    API_HOST: z.string().default("127.0.0.1"),
    API_PORT: port.default(4000),
    REALTIME_HOST: z.string().default("127.0.0.1"),
    REALTIME_PORT: port.default(4001),

    /** Runtime connection (role `conflux_app`, RLS applies). */
    DATABASE_URL: z.string().url(),
    /** Migration connection (schema owner). Defaults to DATABASE_URL. */
    DATABASE_OWNER_URL: z.string().url().optional(),
    /** Outbox publisher connection (role conflux_worker). Defaults to DATABASE_URL. */
    WORKER_DATABASE_URL: z.string().url().optional(),
    /**
     * Request connections to Postgres per API process. Every team view refresh is ~10 parallel
     * reads per device, so 10 starved agent writes on a slow database (live test, 2026-11-30).
     */
    DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(200).default(20),
    REDIS_URL: z.string().url().default("redis://127.0.0.1:6379"),
    /** Comma-separated NATS servers (`nats://host:4222`, `tls://host:4222`). No credentials in the URL. */
    NATS_URL: z.string().default("nats://127.0.0.1:4222"),
    /** NATS client credentials: user + password, or a token (not both). */
    NATS_USER: optionalString,
    NATS_PASSWORD: optionalString,
    NATS_TOKEN: optionalString,
    /** TLS: CA bundle to verify the server; client certificate + key (mutual TLS). File paths. */
    NATS_TLS_CA: optionalString,
    NATS_TLS_CERT: optionalString,
    NATS_TLS_KEY: optionalString,
    /** Explicit opt-in to an unauthenticated, non-loopback NATS in production (private network only). */
    NATS_ALLOW_UNAUTHENTICATED: flag,

    /** Bearer token for `GET /metrics` (≥ 32 characters). Unset = the endpoint does not exist. */
    METRICS_TOKEN: optionalString,

    OIDC_ISSUER: z.string().url().optional(),
    OIDC_CLIENT_ID: z.string().min(1).optional(),
    /** Only for confidential clients (e.g. WorkOS); never sent to the desktop. */
    /** Empty (compose `${OIDC_CLIENT_SECRET:-}` for a public client) counts as unset. */
    OIDC_CLIENT_SECRET: optionalString,
    OIDC_REDIRECT_URI: z.string().default("conflux://auth/callback"),
    OIDC_SCOPES: z.string().default("openid profile email"),

    AUTH_AUDIENCE: z.string().default("conflux-api"),
    /** ES256 private key as a JWK JSON string. Required in production. */
    AUTH_SIGNING_JWK: z.string().optional(),
    AUTH_ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    AUTH_REFRESH_IDLE_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    AUTH_REFRESH_ABSOLUTE_DAYS: z.coerce.number().int().min(1).max(365).default(30),

    /** Browser origins allowed to call the API. Empty = CORS disabled (api.md #204). */
    CORS_ALLOWED_ORIGINS: csv,

    /** Reverse proxies / load balancers allowed to set X-Forwarded-For (see `trustProxy`). */
    TRUST_PROXY: trustProxy,
    /** Explicit opt-in to TRUST_PROXY=true in production (any peer could spoof its address). */
    TRUST_PROXY_ALLOW_ANY: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  })
  .superRefine((cfg, ctx) => {
    const servers = parseNatsServers(cfg.NATS_URL);
    if (servers.length === 0 || servers.some((s) => s === null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["NATS_URL"], message: "must be a comma-separated list of nats:// or tls:// servers" });
    }
    if (servers.some((s) => s?.hasUserInfo)) {
      // nats.js silently drops URL credentials; they would also end up in logs and errors.
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["NATS_URL"], message: "must not contain credentials; use NATS_USER/NATS_PASSWORD or NATS_TOKEN" });
    }
    if (Boolean(cfg.NATS_USER) !== Boolean(cfg.NATS_PASSWORD)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["NATS_USER"], message: "NATS_USER and NATS_PASSWORD must be set together" });
    }
    if (cfg.NATS_TOKEN && (cfg.NATS_USER || cfg.NATS_PASSWORD)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["NATS_TOKEN"], message: "use either NATS_TOKEN or NATS_USER/NATS_PASSWORD, not both" });
    }
    if (Boolean(cfg.NATS_TLS_CERT) !== Boolean(cfg.NATS_TLS_KEY)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["NATS_TLS_CERT"], message: "NATS_TLS_CERT and NATS_TLS_KEY must be set together" });
    }
    if (cfg.METRICS_TOKEN !== undefined && cfg.METRICS_TOKEN.length < 32) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["METRICS_TOKEN"], message: "must be at least 32 characters (e.g. openssl rand -hex 32)" });
    }

    if (cfg.NODE_ENV !== "production") return;
    const natsAuthenticated = Boolean(cfg.NATS_USER || cfg.NATS_TOKEN || cfg.NATS_TLS_CERT);
    const natsLoopbackOnly = servers.every((s) => s !== null && isLoopbackHost(s.hostname));
    if (!natsAuthenticated && !natsLoopbackOnly && !cfg.NATS_ALLOW_UNAUTHENTICATED) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["NATS_URL"],
        message:
          "a non-loopback NATS needs client authentication (NATS_USER/NATS_PASSWORD, NATS_TOKEN or NATS_TLS_CERT/NATS_TLS_KEY); " +
          "set NATS_ALLOW_UNAUTHENTICATED=true only if NATS is reachable solely from this host's private network",
      });
    }
    if (!cfg.AUTH_SIGNING_JWK) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["AUTH_SIGNING_JWK"], message: "required in production" });
    }
    if (!cfg.OIDC_ISSUER || !cfg.OIDC_CLIENT_ID) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["OIDC_ISSUER"], message: "OIDC issuer and client id are required in production" });
    }
    if (cfg.OIDC_ISSUER && !cfg.OIDC_ISSUER.startsWith("https://")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["OIDC_ISSUER"], message: "must use https in production" });
    }
    if (cfg.TRUST_PROXY === true && !cfg.TRUST_PROXY_ALLOW_ANY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TRUST_PROXY"],
        message: "true trusts X-Forwarded-For from any peer; list the proxy IPs/CIDRs, or set TRUST_PROXY_ALLOW_ANY=true",
      });
    }
    for (const origin of cfg.CORS_ALLOWED_ORIGINS) {
      if (origin === "*" || !origin.startsWith("https://")) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["CORS_ALLOWED_ORIGINS"], message: `insecure origin ${origin}` });
      }
    }
  });

export type ServerConfig = z.infer<typeof serverConfigSchema>;

export class ConfigError extends Error {
  public constructor(public readonly issues: string[]) {
    super(`Invalid server configuration:\n  ${issues.join("\n  ")}`);
    this.name = "ConfigError";
  }
}

/** Parses and validates configuration. Error messages name variables, never their values. */
export function loadServerConfig(env: Record<string, string | undefined> = process.env): ServerConfig {
  const result = serverConfigSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`));
  }
  return result.data;
}

/** Local development defaults matching infra/compose/docker-compose.yml. */
export const LOCAL_DEV_ENV: Readonly<Record<string, string>> = Object.freeze({
  DATABASE_URL: "postgres://conflux_app:conflux_app_dev@127.0.0.1:5432/conflux",
  DATABASE_OWNER_URL: "postgres://conflux_owner:conflux_owner_dev@127.0.0.1:5432/conflux",
  WORKER_DATABASE_URL: "postgres://conflux_worker:conflux_worker_dev@127.0.0.1:5432/conflux",
  REDIS_URL: "redis://127.0.0.1:6379",
  NATS_URL: "nats://127.0.0.1:4222",
  OIDC_ISSUER: "http://127.0.0.1:8080/realms/conflux",
  OIDC_CLIENT_ID: "conflux-desktop",
});
