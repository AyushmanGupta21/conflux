import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import type { Redis } from "ioredis";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import type { ServerConfig } from "@conflux/config";
import type { Database } from "@conflux/db";
import { registerAuthentication, type AuthDeps } from "./auth/authRoutes";
import { registerTenantBoundary } from "./authz/access";
import { registerErrorHandling } from "./plugins/errorHandler";
import { genRequestId, registerRequestContext } from "./plugins/requestContext";
import { registerHealthRoutes, type ReadinessCheck } from "./routes/health";
import { registerProjectWriteGate } from "./plugins/projectWriteGate";
import { registerMetrics, type MetricsOptions } from "./metrics/metricsRoute";

export const API_PREFIX = "/api/v1";

export interface AppDeps {
  config: Pick<ServerConfig, "NODE_ENV" | "LOG_LEVEL" | "SERVICE_VERSION" | "CORS_ALLOWED_ORIGINS"> &
    Partial<Pick<ServerConfig, "TRUST_PROXY">>;
  readiness?: Record<string, ReadinessCheck>;
  /** Registers versioned routes under /api/v1 (projects, tasks, auth … added per slice). */
  routes?: Array<(api: FastifyInstance) => void | Promise<void>>;
  logger?: FastifyServerOptions["logger"];
  /** Enables the `authenticate` gate for protected routes (TASK-API-003). */
  auth?: Pick<AuthDeps, "sessions" | "tokens">;
  /** Enables the tenant boundary (`resolveTenant`, TASK-API-005) for data routes. */
  db?: Database;
  /** Shared rate-limit store across API replicas; in-memory when absent (tests, single node). */
  rateLimitRedis?: Redis;
  /** Enables the token-protected `GET /metrics` (METRICS_TOKEN); absent = no endpoint. */
  metrics?: MetricsOptions;
}

export { ok } from "./envelope";

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      deps.logger ??
      (deps.config.LOG_LEVEL === "silent"
        ? false
        : {
            level: deps.config.LOG_LEVEL,
            // Never log credentials (api.md #118, security.md #74).
            redact: {
              paths: [
                "req.headers.authorization",
                "req.headers.cookie",
                'req.headers["idempotency-key"]',
                "*.access_token",
                "*.refresh_token",
                "*.code_verifier",
                "*.client_secret",
                "*.password",
                "*.pass",
                "*.token",
              ],
              censor: "[redacted]",
            },
          }),
    genReqId: genRequestId,
    requestIdHeader: false,
    bodyLimit: 1024 * 1024,
    // X-Forwarded-For is honoured only from the configured proxies (TRUST_PROXY; none by
    // default), so the request IP — the rate-limit key and the logged client address — cannot
    // be spoofed by a client talking to the API directly.
    trustProxy: deps.config.TRUST_PROXY ?? false,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  registerRequestContext(app);
  registerErrorHandling(app);

  // Explicit trusted-origin policy; never `*` (api.md #204). Desktop requests from the
  // main process carry no Origin header and are unaffected.
  await app.register(cors, {
    origin: deps.config.CORS_ALLOWED_ORIGINS.length > 0 ? deps.config.CORS_ALLOWED_ORIGINS : false,
    credentials: false,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
    allowedHeaders: ["authorization", "content-type", "idempotency-key", "if-match", "x-request-id", "traceparent"],
    exposedHeaders: ["x-request-id", "traceparent", "etag"],
  });

  app.addHook("onSend", async (_request, reply) => {
    reply.header("cache-control", "no-store");
    reply.header("x-content-type-options", "nosniff");
  });

  // Opt-in per route (`config.rateLimit`), e.g. sign-in and refresh (security.md #134).
  await app.register(rateLimit, {
    global: false,
    // If Redis is unavailable, keep serving (and log) rather than failing every sign-in.
    ...(deps.rateLimitRedis ? { redis: deps.rateLimitRedis, nameSpace: "cfx:rl:", skipOnError: true } : {}),
    errorResponseBuilder: (request, context) => ({
      statusCode: 429,
      error: { code: "RATE_LIMITED", message: "Too many requests. Try again shortly.", details: { retry_after_ms: context.ttl } },
      request_id: request.id,
    }),
  });

  if (deps.auth) registerAuthentication(app, deps.auth);
  if (deps.db) registerTenantBoundary(app, deps.db);

  // Before the routes so its latency hook sees every one of them.
  if (deps.metrics) registerMetrics(app, deps.metrics);

  registerHealthRoutes(app, { version: deps.config.SERVICE_VERSION, checks: deps.readiness ?? {} });

  // Writers waiting on a project's event-sequence lock must not hold pooled connections
  // (load test, docs/ops/load-test.md). Registered before the routes it wraps.
  registerProjectWriteGate(app);

  await app.register(
    async (api) => {
      for (const register of deps.routes ?? []) await register(api);
    },
    { prefix: API_PREFIX },
  );

  return app;
}
