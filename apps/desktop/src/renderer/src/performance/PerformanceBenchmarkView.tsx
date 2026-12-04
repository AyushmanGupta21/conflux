import React, { useEffect } from "react";
import { Zap, RefreshCw, CircleCheck, CircleX, CircleDashed, X, CircleAlert, Timer, Activity, Clock, Gauge } from "lucide-react";
import type { BenchmarkId, BenchmarkResult } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { EmptyState } from "../components/ui/empty-state";
import { Skeleton } from "../components/ui/skeleton";
import { usePerformanceStore } from "./performanceStore";

interface BenchmarkMetadata {
  id: BenchmarkId;
  name: string;
  target: string;
  category: "Desktop" | "Workspace" | "Editor" | "Terminal" | "Agent" | "Network" | "Resilience";
}

const ALL_BENCHMARKS: BenchmarkMetadata[] = [
  {
    id: "TASK-PERF-001",
    name: "Desktop Startup Initialization Benchmark",
    target: "< 3000 ms (p95)",
    category: "Desktop",
  },
  {
    id: "TASK-PERF-002",
    name: "Workspace Open & Hydration Benchmark",
    target: "< 500 ms (p95)",
    category: "Workspace",
  },
  {
    id: "TASK-PERF-003",
    name: "Large File Tree Virtualization Benchmark (10k items)",
    target: "< 100 ms (p95)",
    category: "Workspace",
  },
  {
    id: "TASK-PERF-004",
    name: "Monaco Editor Buffer & Tokenization Benchmark",
    target: "< 50 ms (p95)",
    category: "Editor",
  },
  {
    id: "TASK-PERF-005",
    name: "xterm.js Terminal Burst Streaming Throughput",
    target: "> 5000 lines/sec",
    category: "Terminal",
  },
  {
    id: "TASK-PERF-006",
    name: "Agent Event & Telemetry Streaming Throughput",
    target: "> 1000 events/sec (p95 < 2.0 ms)",
    category: "Agent",
  },
  {
    id: "TASK-PERF-007",
    name: "WebSocket & Realtime Event Delivery Latency",
    target: "< 250 ms (p95 target per spec)",
    category: "Network",
  },
  {
    id: "TASK-PERF-008",
    name: "Memory Soak & Garbage Collection Stability Test",
    target: "< 5.0 MB heap growth",
    category: "Resilience",
  },
  {
    id: "TASK-PERF-009",
    name: "8-Hour Desktop Session Accelerated Soak Simulation",
    target: "Ring buffer capped at <= 1,000 traces, bounded heap",
    category: "Resilience",
  },
];

/** Stat tile: label above, value below, optional leading icon. Text wears text tokens; the icon carries the state. */
function StatTile({
  label,
  value,
  icon,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  icon?: React.ReactNode;
  tone?: "success" | "danger" | "info" | "neutral";
}): JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-label">{label}</span>
      <span
        className={cn(
          "inline-flex items-center gap-1.5 text-lg font-semibold tabular-nums [&_svg]:size-4 [&_svg]:shrink-0",
          tone === "success" && "text-success",
          tone === "danger" && "text-danger",
          tone === "info" && "text-info",
          (tone === "neutral" || !tone) && "text-fg",
        )}
      >
        {icon}
        <span className="truncate">{value}</span>
      </span>
    </div>
  );
}

/** Small metric cell inside a benchmark card. */
function MetricCell({
  label,
  value,
  tone,
}: {
  label: string;
  value: React.ReactNode;
  tone?: "info" | "agent" | "success" | "danger";
}): JSX.Element {
  return (
    <div className="flex flex-col gap-0.5 rounded-md bg-surface-sunken px-2 py-1.5">
      <span className="text-2xs text-fg-subtle">{label}</span>
      <span
        className={cn(
          "text-md font-semibold tabular-nums",
          tone === "info" && "text-info",
          tone === "agent" && "text-agent",
          tone === "success" && "text-success",
          tone === "danger" && "text-danger",
          !tone && "text-fg",
        )}
      >
        {value}
      </span>
    </div>
  );
}

/**
 * Performance & Soak Test Suite dashboard (Section 66, TASK-PERF-001..009).
 * Header actions · KPI summary · one card per benchmark with status + metrics.
 * Every data-testid and visible text asserted by performanceBenchmarks.e2e.spec.ts is preserved.
 */
export const PerformanceBenchmarkView: React.FC = () => {
  const {
    isRunning,
    latestReport,
    error,
    runBenchmarks,
    fetchLatestReport,
    clearError,
  } = usePerformanceStore();

  useEffect(() => {
    void fetchLatestReport();
  }, [fetchLatestReport]);

  const resultsMap = React.useMemo(() => {
    const map = new Map<string, BenchmarkResult>();
    if (latestReport?.results) {
      for (const res of latestReport.results) {
        map.set(res.id, res);
      }
    }
    return map;
  }, [latestReport]);

  return (
    <div data-testid="performance-benchmark-view" className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto text-fg">
      {/* Error notification */}
      {error ? (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md border border-danger/40 bg-danger-bg px-3 py-2 text-xs text-danger animate-fade-in"
        >
          <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1">{error}</span>
          <Button variant="ghost" size="icon-sm" aria-label="Dismiss error" onClick={clearError} className="text-danger hover:text-danger">
            <X />
          </Button>
        </div>
      ) : null}

      {/* Action header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border-subtle bg-surface-raised px-4 py-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-2 text-base font-semibold text-fg">
              <Zap className="size-4 text-warn" aria-hidden="true" />
              Automated Performance &amp; Soak Test Suite
            </span>
            <Badge tone="info">Section 66 (P1)</Badge>
          </div>
          <p className="text-sm text-fg-muted">
            Continuous benchmarking for boot latency, tree virtualization, editor/terminal streaming, and memory soak.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            data-testid="perf-refresh-report-btn"
            onClick={() => void fetchLatestReport()}
            disabled={isRunning}
          >
            <RefreshCw /> Refresh
          </Button>
          <Button
            variant="primary"
            size="sm"
            data-testid="perf-run-all-btn"
            onClick={() => void runBenchmarks(false)}
            disabled={isRunning}
            loading={isRunning}
          >
            {isRunning ? null : <Zap />}
            {isRunning ? "Running Benchmarks…" : "Run All Benchmarks"}
          </Button>
        </div>
      </div>

      {/* Summary KPI banner */}
      {latestReport ? (
        <div
          data-testid="perf-summary-card"
          className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-3 rounded-lg border border-border-subtle bg-surface-raised px-4 py-3 animate-fade-in"
        >
          <StatTile
            label="Status"
            tone={latestReport.failedCount === 0 ? "success" : "danger"}
            icon={latestReport.failedCount === 0 ? <CircleCheck aria-hidden="true" /> : <CircleX aria-hidden="true" />}
            value={latestReport.failedCount === 0 ? "All passed" : `${latestReport.failedCount} failed`}
          />
          <StatTile
            label="Passed benchmarks"
            icon={<Gauge aria-hidden="true" className="text-fg-subtle" />}
            value={`${latestReport.passedCount} / ${latestReport.results.length}`}
          />
          <StatTile label="Total suite runtime" tone="info" icon={<Timer aria-hidden="true" />} value={`${latestReport.totalDurationMs} ms`} />
          <StatTile
            label="Last run"
            icon={<Clock aria-hidden="true" className="text-fg-subtle" />}
            value={<span className="text-base font-medium text-fg-muted">{new Date(latestReport.timestamp).toLocaleTimeString()}</span>}
          />
        </div>
      ) : isRunning ? (
        <div
          className="grid grid-cols-[repeat(auto-fit,minmax(140px,1fr))] gap-3 rounded-lg border border-border-subtle bg-surface-raised px-4 py-3"
          role="status"
          aria-label="Running benchmarks"
        >
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="flex flex-col gap-1.5">
              <Skeleton className="h-2.5 w-20" />
              <Skeleton className="h-5 w-24" />
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-lg border border-border-subtle bg-surface-raised">
          <EmptyState
            compact
            icon={<Activity />}
            title="No benchmark report"
            description="No suite has run yet in this session. Run all benchmarks to produce a report with pass/fail status, latency and throughput for every task."
            action={
              <Button variant="primary" size="sm" onClick={() => void runBenchmarks(false)} disabled={isRunning}>
                <Zap /> Run All Benchmarks
              </Button>
            }
          />
        </div>
      )}

      {/* Benchmark cards */}
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-3" aria-label="Benchmarks">
        {ALL_BENCHMARKS.map((b) => {
          const res = resultsMap.get(b.id);
          const isPassed = res?.passed ?? null;
          const statusTone = isPassed === true ? "success" : isPassed === false ? "danger" : "neutral";

          return (
            <li
              key={b.id}
              data-testid={`perf-card-${b.id}`}
              className={cn(
                "flex flex-col gap-2.5 rounded-lg border bg-surface-raised p-3.5 transition-ui hover:border-border-strong",
                isPassed === false ? "border-danger/40" : "border-border-subtle",
                isRunning && !res && "animate-pulse-soft",
              )}
            >
              {/* Card header */}
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-col gap-1">
                  <div className="flex items-center gap-1.5">
                    <span className="text-2xs uppercase tracking-label text-fg-subtle">{b.category}</span>
                  </div>
                  <span className="text-md font-semibold text-fg">{b.name}</span>
                </div>

                <Badge data-testid={`perf-status-${b.id}`} tone={statusTone} className="shrink-0">
                  {isPassed === true ? (
                    <CircleCheck aria-hidden="true" />
                  ) : isPassed === false ? (
                    <CircleX aria-hidden="true" />
                  ) : (
                    <CircleDashed aria-hidden="true" className={cn(isRunning && "animate-spin-slow")} />
                  )}
                  {isPassed === true ? "Passed" : isPassed === false ? "Failed" : "Pending"}
                </Badge>
              </div>

              {/* Target budget */}
              <div className="flex items-center justify-between gap-2 rounded-md bg-surface-sunken px-2 py-1 text-xs text-fg-muted">
                <span>Target Specification:</span>
                <span className="font-mono font-semibold text-info">{b.target}</span>
              </div>

              {/* Metrics */}
              {res ? (
                <div className="grid grid-cols-2 gap-1.5">
                  <MetricCell label="Duration / Latency" value={`${res.durationMs} ms`} />

                  {res.p95Ms !== undefined ? <MetricCell label="P95 Latency" tone="info" value={`${res.p95Ms} ms`} /> : null}

                  {res.operationsPerSec !== undefined ? (
                    <MetricCell label="Throughput" tone="agent" value={`${res.operationsPerSec.toLocaleString()} / sec`} />
                  ) : null}

                  {res.memoryDeltaMb !== undefined ? (
                    <MetricCell
                      label="Net Heap Delta"
                      tone={res.memoryDeltaMb > 5.0 ? "danger" : "success"}
                      value={`+${res.memoryDeltaMb} MB`}
                    />
                  ) : null}
                </div>
              ) : isRunning ? (
                <div className="grid grid-cols-2 gap-1.5" role="status" aria-label="Running">
                  <Skeleton className="h-10" />
                  <Skeleton className="h-10" />
                </div>
              ) : (
                <p className="py-1 text-xs italic text-fg-subtle">Awaiting benchmark run execution…</p>
              )}

              {/* Details */}
              {res?.details ? <p className="text-xs leading-normal text-fg-muted">{res.details}</p> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
};
