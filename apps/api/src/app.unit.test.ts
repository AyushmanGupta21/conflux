import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp, ok } from "./app";
import { API_ERROR_CODES, ApiError, HTTP_STATUS_FOR_CODE } from "./errors";
import { decodeCursor, encodeCursor, pageQuerySchema, toPage } from "./pagination";
import { parseTraceparent } from "./plugins/requestContext";

const config = { NODE_ENV: "test" as const, LOG_LEVEL: "silent" as const, SERVICE_VERSION: "9.9.9", CORS_ALLOWED_ORIGINS: [] as string[] };

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function testApp(extra: Partial<Parameters<typeof buildApp>[0]> = {}): Promise<FastifyInstance> {
  app = await buildApp({
    config,
    routes: [
      (api) => {
        const typed = api.withTypeProvider<ZodTypeProvider>();
        typed.post(
          "/echo",
          { schema: { body: z.object({ name: z.string().min(1).max(10) }) } },
          async (request, reply) => ok(request, reply, { name: request.body.name }, { status: 201 }),
        );
        typed.get("/boom", async () => {
          throw new Error("database password=hunter2 exploded");
        });
        typed.get("/conflict", async () => {
          throw new ApiError("RESOURCE_VERSION_CONFLICT", undefined, { expected: 3, actual: 4 });
        });
        typed.get("/list", { schema: { querystring: pageQuerySchema } }, async (request, reply) => {
          const rows = Array.from({ length: 5 }, (_, i) => ({ id: `task_${i}`, createdAt: new Date(Date.UTC(2026, 0, 5 - i)) }));
          const page = toPage(rows.slice(0, request.query.limit + 1), request.query.limit);
          return ok(request, reply, page.items, { nextCursor: page.nextCursor });
        });
      },
    ],
    ...extra,
  });
  return app;
}

describe("envelope and request context (api.md #5, #6)", () => {
  it("wraps success with request_id and trace_id and echoes them in headers", async () => {
    const a = await testApp();
    const res = await a.inject({ method: "POST", url: "/api/v1/echo", payload: { name: "ok" } });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ data: { name: "ok" } });
    expect(body.request_id).toMatch(/^req_[0-9A-Z]{26}$/);
    expect(body.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(res.headers["x-request-id"]).toBe(body.request_id);
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("accepts a well-formed client request id and continues a W3C trace", async () => {
    const a = await testApp();
    const res = await a.inject({
      method: "POST",
      url: "/api/v1/echo",
      payload: { name: "ok" },
      headers: { "x-request-id": "client-req-12345", traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
    });
    expect(res.json()).toMatchObject({ request_id: "client-req-12345", trace_id: "4bf92f3577b34da6a3ce929d0e0e4736" });
    expect(String(res.headers["traceparent"])).toMatch(/^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-01$/);
  });

  it("replaces a malformed request id", async () => {
    const a = await testApp();
    const res = await a.inject({ method: "POST", url: "/api/v1/echo", payload: { name: "x" }, headers: { "x-request-id": "bad id\n" } });
    expect(res.json().request_id).toMatch(/^req_/);
  });

  it("rejects malformed traceparents", () => {
    expect(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01")).toBeNull();
    expect(parseTraceparent("garbage")).toBeNull();
  });
});

describe("errors (api.md #119)", () => {
  it("maps every code to an HTTP status", () => {
    for (const code of API_ERROR_CODES) expect(HTTP_STATUS_FOR_CODE[code]).toBeGreaterThanOrEqual(400);
  });

  it("returns VALIDATION_ERROR with Zod issues", async () => {
    const a = await testApp();
    const res = await a.inject({ method: "POST", url: "/api/v1/echo", payload: { name: "" } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: "VALIDATION_ERROR", details: { issues: [{ path: ["name"] }] } } });
  });

  it("returns VALIDATION_ERROR for malformed JSON", async () => {
    const a = await testApp();
    const res = await a.inject({ method: "POST", url: "/api/v1/echo", payload: "{nope", headers: { "content-type": "application/json" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_ERROR");
  });

  it("returns typed ApiErrors with details", async () => {
    const a = await testApp();
    const res = await a.inject({ method: "GET", url: "/api/v1/conflict" });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "RESOURCE_VERSION_CONFLICT", details: { expected: 3, actual: 4 } } });
  });

  it("hides internals of unexpected errors", async () => {
    const a = await testApp();
    const res = await a.inject({ method: "GET", url: "/api/v1/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("SERVER_UNAVAILABLE");
    expect(res.body).not.toContain("hunter2");
  });

  it("returns NOT_FOUND in the envelope for unknown routes", async () => {
    const a = await testApp();
    const res = await a.inject({ method: "GET", url: "/api/v1/nope" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: { code: "NOT_FOUND" } });
  });
});

describe("pagination (api.md #107-#109)", () => {
  it("round-trips cursors and rejects tampered ones", () => {
    const pos = { createdAt: new Date("2026-11-05T10:00:00.000Z"), id: "task_01ABC" };
    expect(decodeCursor(encodeCursor(pos))).toEqual(pos);
    expect(() => decodeCursor("not-a-cursor")).toThrow(ApiError);
    const injected = Buffer.from(JSON.stringify(["2026-11-05T10:00:00.000Z", "x' OR 1=1"])).toString("base64url");
    expect(() => decodeCursor(injected)).toThrow(ApiError);
  });

  it("caps the page size and returns next_cursor", async () => {
    const a = await testApp();
    const res = await a.inject({ method: "GET", url: "/api/v1/list?limit=2" });
    const body = res.json();
    expect(body.data).toHaveLength(2);
    expect(decodeCursor(body.next_cursor).id).toBe("task_1");
    expect((await a.inject({ method: "GET", url: "/api/v1/list?limit=500" })).statusCode).toBe(400);
  });
});

describe("health", () => {
  it("reports liveness and per-dependency readiness without error details", async () => {
    const a = await testApp({
      readiness: {
        postgres: async () => undefined,
        redis: async () => {
          throw new Error("ECONNREFUSED 10.0.0.5:6379");
        },
      },
    });
    expect((await a.inject({ method: "GET", url: "/healthz" })).json()).toEqual({ status: "ok", version: "9.9.9" });
    const ready = await a.inject({ method: "GET", url: "/readyz" });
    expect(ready.statusCode).toBe(503);
    expect(ready.json()).toEqual({ status: "not_ready", checks: { postgres: "ok", redis: "down" } });
    expect(ready.body).not.toContain("10.0.0.5");
  });
});

describe("CORS (api.md #204)", () => {
  it("is disabled unless origins are allowlisted, and never wildcard", async () => {
    const closed = await testApp();
    const res = await closed.inject({ method: "OPTIONS", url: "/api/v1/echo", headers: { origin: "https://evil.test", "access-control-request-method": "POST" } });
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    await closed.close();

    app = await buildApp({ config: { ...config, CORS_ALLOWED_ORIGINS: ["https://app.conflux.dev"] } });
    const allowed = await app.inject({ method: "OPTIONS", url: "/healthz", headers: { origin: "https://app.conflux.dev", "access-control-request-method": "GET" } });
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.conflux.dev");
    const denied = await app.inject({ method: "OPTIONS", url: "/healthz", headers: { origin: "https://evil.test", "access-control-request-method": "GET" } });
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
