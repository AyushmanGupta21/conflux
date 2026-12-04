import { createHash, timingSafeEqual } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { FastifyInstance } from "fastify";
import { ApiError } from "../errors";
import { Histogram, PROMETHEUS_CONTENT_TYPE, renderPrometheus, type MetricFamily } from "./prometheus";

/**
 * `GET /metrics` (production-deployment.md G4): Prometheus text for operators, never public.
 * - Exists only when METRICS_TOKEN is configured; every scrape must present
 *   `Authorization: Bearer <METRICS_TOKEN>` (compared in constant time).
 * - The edge (Caddy) answers 404 for /metrics, so only the private network / loopback reaches it.
 * - Labels are route templates, methods, status codes and fixed pool names: no ids, no tenants.
 */
export interface MetricsOptions {
  token: string;
  /** Extra families gathered at scrape time (pools, outbox, sockets, NATS). Must not throw. */
  collect?: () => Promise<MetricFamily[]>;
  /** Static labels for `conflux_build_info`. */
  version?: string;
}

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** Constant-time check of an `Authorization: Bearer …` header against the configured token. */
export function bearerMatches(header: string | undefined, expected: string): boolean {
  const match = /^Bearer[ ]+(\S+)[ ]*$/i.exec(header ?? "");
  // Always hash and compare, so a missing header costs the same as a wrong one.
  const provided = digest(match?.[1] ?? "");
  return timingSafeEqual(provided, digest(expected)) && match !== null;
}

function processFamilies(eventLoop: ReturnType<typeof monitorEventLoopDelay>): MetricFamily[] {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  const seconds = (ns: number) => (Number.isFinite(ns) ? ns / 1e9 : 0);
  const families: MetricFamily[] = [
    { name: "process_uptime_seconds", help: "Seconds since the API process started.", type: "gauge", samples: [{ value: process.uptime() }] },
    { name: "process_resident_memory_bytes", help: "Resident set size.", type: "gauge", samples: [{ value: memory.rss }] },
    { name: "process_cpu_seconds_total", help: "User + system CPU time.", type: "counter", samples: [{ value: (cpu.user + cpu.system) / 1e6 }] },
    { name: "nodejs_heap_used_bytes", help: "V8 heap in use.", type: "gauge", samples: [{ value: memory.heapUsed }] },
    { name: "nodejs_heap_total_bytes", help: "V8 heap allocated.", type: "gauge", samples: [{ value: memory.heapTotal }] },
    { name: "nodejs_external_memory_bytes", help: "Memory of C++ objects bound to JS (buffers).", type: "gauge", samples: [{ value: memory.external }] },
    {
      name: "nodejs_eventloop_delay_seconds",
      help: "Event-loop delay since the previous scrape.",
      type: "gauge",
      samples: [
        { labels: { quantile: "0.5" }, value: seconds(eventLoop.percentile(50)) },
        { labels: { quantile: "0.99" }, value: seconds(eventLoop.percentile(99)) },
        { labels: { quantile: "1" }, value: seconds(eventLoop.max) },
      ],
    },
  ];
  eventLoop.reset();
  return families;
}

export function registerMetrics(app: FastifyInstance, options: MetricsOptions): void {
  const http = new Histogram("conflux_http_request_duration_seconds", "HTTP request latency by route template, method and status.");
  const eventLoop = monitorEventLoopDelay({ resolution: 20 });
  eventLoop.enable();
  app.addHook("onClose", async () => eventLoop.disable());

  app.addHook("onResponse", async (request, reply) => {
    // Unmatched URLs share one label so scanners cannot create unbounded series.
    const route = request.routeOptions.url ?? "unmatched";
    http.observe({ method: request.method, route, status: String(reply.statusCode) }, reply.elapsedTime / 1000);
  });

  app.get("/metrics", { logLevel: "warn" }, async (request, reply) => {
    if (!bearerMatches(request.headers.authorization, options.token)) {
      void reply.header("www-authenticate", 'Bearer realm="metrics"');
      throw new ApiError("AUTH_REQUIRED");
    }
    const families: MetricFamily[] = [
      { name: "conflux_build_info", help: "Running API version.", type: "gauge", samples: [{ labels: { version: options.version ?? "unknown" }, value: 1 }] },
      ...processFamilies(eventLoop),
      ...(options.collect ? await options.collect() : []),
      http.family(),
    ];
    return reply.type(PROMETHEUS_CONTENT_TYPE).send(renderPrometheus(families));
  });
}
