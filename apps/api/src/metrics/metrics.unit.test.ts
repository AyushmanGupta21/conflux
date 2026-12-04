import type { FastifyInstance } from "fastify";
import type { Database } from "@conflux/db";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../app";
import { bearerMatches } from "./metricsRoute";
import { Histogram, renderPrometheus } from "./prometheus";
import { outboxFamilies, poolFamilies, realtimeFamilies } from "./sources";

/**
 * GET /metrics (gap G4): token-protected Prometheus text with pool, outbox, socket, NATS,
 * process and HTTP series; no tenant ids in labels.
 */
const TOKEN = Array.from({ length: 4 }, () => Math.random().toString(36).slice(2, 12).padEnd(10, "0")).join("");
const config = { NODE_ENV: "test" as const, LOG_LEVEL: "silent" as const, SERVICE_VERSION: "1.2.3-test", CORS_ALLOWED_ORIGINS: [] };

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

const failingDb = { execute: async () => Promise.reject(new Error("db down")) } as unknown as Database;
const outboxDb = {
  execute: async () => ({ rows: [{ pending: 3, oldest_s: 42.5, max_attempts: 2 }] }),
} as unknown as Database;

async function metricsApp(db: Database = outboxDb): Promise<FastifyInstance> {
  app = await buildApp({
    config,
    metrics: {
      token: TOKEN,
      version: config.SERVICE_VERSION,
      collect: async () => [
        ...poolFamilies({ app: { totalCount: 5, idleCount: 2, waitingCount: 1, options: { max: 20 } } }),
        ...(await outboxFamilies(db)),
        ...realtimeFamilies({ connections: 7, natsConnected: true }),
      ],
    },
    routes: [(api) => void api.get("/things/:thingId", async () => ({ ok: true }))],
  });
  return app;
}

const SAMPLE_LINE = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{([a-zA-Z_][a-zA-Z0-9_]*="([^"\\]|\\.)*",?)*\})? (-?[0-9.]+(e[+-]?[0-9]+)?|NaN|[+-]Inf)$/;

function value(body: string, series: string): number | undefined {
  const line = body.split("\n").find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

describe("GET /metrics", () => {
  it("does not exist when no METRICS_TOKEN is configured", async () => {
    app = await buildApp({ config });
    expect((await app.inject({ method: "GET", url: "/metrics", headers: { authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(404);
  });

  it("requires the bearer token", async () => {
    const a = await metricsApp();
    for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: `Basic ${TOKEN}` }, { authorization: `Bearer ${TOKEN}x` }, { authorization: "Bearer " }]) {
      const res = await a.inject({ method: "GET", url: "/metrics", headers });
      expect(res.statusCode).toBe(401);
      expect(res.headers["www-authenticate"]).toMatch(/^Bearer/);
      expect(res.body).not.toContain("conflux_");
      expect(res.json().error.code).toBe("AUTH_REQUIRED");
    }
  });

  it("returns valid Prometheus text with the expected series", async () => {
    const a = await metricsApp();
    const tenantId = "org_01SECRETTENANTID0000000000";
    expect((await a.inject({ method: "GET", url: `/api/v1/things/${tenantId}` })).statusCode).toBe(200);
    expect((await a.inject({ method: "GET", url: `/nope/${tenantId}` })).statusCode).toBe(404);

    const res = await a.inject({ method: "GET", url: "/metrics", headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    const body = res.body;
    for (const line of body.trimEnd().split("\n")) {
      if (line.startsWith("# HELP ") || line.startsWith("# TYPE ")) continue;
      expect(line).toMatch(SAMPLE_LINE);
    }
    expect(value(body, 'conflux_build_info{version="1.2.3-test"}')).toBe(1);
    expect(value(body, 'conflux_db_pool_connections{pool="app"}')).toBe(5);
    expect(value(body, 'conflux_db_pool_idle_connections{pool="app"}')).toBe(2);
    expect(value(body, 'conflux_db_pool_waiting_requests{pool="app"}')).toBe(1);
    expect(value(body, 'conflux_db_pool_max_connections{pool="app"}')).toBe(20);
    expect(value(body, "conflux_outbox_metrics_up")).toBe(1);
    expect(value(body, "conflux_outbox_pending_events")).toBe(3);
    expect(value(body, "conflux_outbox_oldest_pending_age_seconds")).toBe(42.5);
    expect(value(body, "conflux_outbox_max_attempts")).toBe(2);
    expect(value(body, "conflux_realtime_connections")).toBe(7);
    expect(value(body, "conflux_nats_connected")).toBe(1);
    expect(value(body, "process_uptime_seconds")).toBeGreaterThan(0);
    expect(value(body, "process_resident_memory_bytes")).toBeGreaterThan(0);
    expect(body).toMatch(/^nodejs_eventloop_delay_seconds\{quantile="0.99"\} /m);
    expect(body).toContain("# TYPE conflux_http_request_duration_seconds histogram");
    expect(value(body, 'conflux_http_request_duration_seconds_count{method="GET",route="/api/v1/things/:thingId",status="200"}')).toBe(1);
    expect(value(body, 'conflux_http_request_duration_seconds_bucket{method="GET",route="/api/v1/things/:thingId",status="200",le="+Inf"}')).toBe(1);
    expect(value(body, 'conflux_http_request_duration_seconds_count{method="GET",route="unmatched",status="404"}')).toBe(1);
    // Route templates only: no ids, tenants or raw paths in labels.
    expect(body).not.toContain(tenantId);
    expect(body).not.toContain(TOKEN);
  });

  it("reports a failed outbox query as down instead of failing the scrape", async () => {
    const a = await metricsApp(failingDb);
    const res = await a.inject({ method: "GET", url: "/metrics", headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.statusCode).toBe(200);
    expect(value(res.body, "conflux_outbox_metrics_up")).toBe(0);
    expect(value(res.body, "conflux_outbox_pending_events")).toBe(0);
  });
});

describe("prometheus helpers", () => {
  it("compares bearer tokens exactly", () => {
    expect(bearerMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(bearerMatches(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(bearerMatches(undefined, TOKEN)).toBe(false);
    expect(bearerMatches(`Bearer ${TOKEN.slice(1)}`, TOKEN)).toBe(false);
    expect(bearerMatches(`Bearer ${TOKEN} extra`, TOKEN)).toBe(false);
  });

  it("escapes label values and renders cumulative histograms", () => {
    const h = new Histogram("t_seconds", "test", [0.1, 1]);
    h.observe({ route: 'a"b\\c' }, 0.05);
    h.observe({ route: 'a"b\\c' }, 0.5);
    const text = renderPrometheus([h.family()]);
    expect(text).toContain('t_seconds_bucket{route="a\\"b\\\\c",le="0.1"} 1');
    expect(text).toContain('t_seconds_bucket{route="a\\"b\\\\c",le="1"} 2');
    expect(text).toContain('t_seconds_bucket{route="a\\"b\\\\c",le="+Inf"} 2');
    expect(text).toContain('t_seconds_count{route="a\\"b\\\\c"} 2');
    expect(() => renderPrometheus([{ name: "bad-name", help: "", type: "gauge", samples: [] }])).toThrow();
  });
});
