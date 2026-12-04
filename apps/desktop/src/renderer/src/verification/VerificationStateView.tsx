import * as React from "react";
import { Zap, Loader2, ShieldCheck, ShieldAlert, ShieldQuestion, Clock, Terminal } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Badge } from "../components/ui/badge";
import { EmptyState } from "../components/ui/empty-state";
import { useVerificationStore } from "./verificationStore";

/**
 * Verification (docs/ui-ux.md §135-§139): pipeline state banner, KPI tiles, and the
 * raw output of the latest job. "Run verification" executes the full DAG pipeline.
 */
export const VerificationStateView: React.FC = () => {
  const latestJob = useVerificationStore((state) => state.latestJob);
  const isRunning = useVerificationStore((state) => state.isRunning);
  const runPipeline = useVerificationStore((state) => state.runPipeline);

  const diagnostics = latestJob?.diagnostics ?? [];
  const errors = diagnostics.filter((d) => d.severity === "error");
  const warnings = diagnostics.filter((d) => d.severity === "warning");
  const durationMs = latestJob?.endedAt && latestJob?.startedAt ? latestJob.endedAt - latestJob.startedAt : null;

  const banner = isRunning
    ? { text: "Running verification…", tone: "agent", Icon: Loader2, spin: true }
    : !latestJob
      ? { text: "Not run", tone: "neutral", Icon: ShieldQuestion, spin: false }
      : latestJob.status === "passed"
        ? { text: "All checks passed", tone: "success", Icon: ShieldCheck, spin: false }
        : latestJob.status === "stale"
          ? { text: "Verification stale", tone: "warn", Icon: ShieldQuestion, spin: false }
          : latestJob.status === "timed_out"
            ? { text: "Checks timed out (no verdict on the code)", tone: "warn", Icon: ShieldQuestion, spin: false }
          : { text: "Verification failed", tone: "danger", Icon: ShieldAlert, spin: false };

  const toneText: Record<string, string> = {
    agent: "text-agent border-agent/40 bg-agent-bg",
    neutral: "text-fg-muted border-border bg-surface-raised",
    success: "text-success border-success/40 bg-success-bg",
    warn: "text-warn border-warn/40 bg-warn-bg",
    danger: "text-danger border-danger/40 bg-danger-bg",
  };

  return (
    <div data-testid="verification-state-view" className="flex h-full min-h-0 flex-col gap-3 overflow-auto p-3 text-fg">
      <div className="flex flex-wrap items-center gap-3">
        <span
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-semibold uppercase tracking-label",
            toneText[banner.tone],
            !isRunning && "verify-status-settle",
          )}
        >
          <banner.Icon className={cn("size-3.5", banner.spin && "verify-running-spinner")} aria-hidden="true" />
          {banner.text}
        </span>
        {durationMs !== null ? (
          <span className="inline-flex items-center gap-1 text-xs text-fg-subtle">
            <Clock className="size-3.5" aria-hidden="true" /> {durationMs}ms
          </span>
        ) : null}
        {latestJob ? <Badge tone="outline">{latestJob.taskType}</Badge> : null}
        <Button variant="primary" size="sm" className="ml-auto" data-testid="run-verification-btn" disabled={isRunning} loading={isRunning} onClick={() => void runPipeline()}>
          <Zap /> {isRunning ? "Running checks…" : "Run verification"}
        </Button>
      </div>

      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Kpi label="Pipeline" value={latestJob?.status ?? "ready"} tone={latestJob?.status === "passed" ? "text-success" : latestJob?.status === "failed" ? "text-danger" : "text-fg"} />
        <Kpi label="Errors" value={errors.length === 0 ? "0" : String(errors.length)} tone={errors.length > 0 ? "text-danger" : "text-success"} />
        <Kpi label="Warnings" value={String(warnings.length)} tone={warnings.length > 0 ? "text-warn" : "text-success"} />
        <Kpi label="Diagnostics" value={String(diagnostics.length)} tone="text-info" />
      </div>

      <section className="flex min-h-0 flex-1 flex-col gap-2">
        <h3 className="text-label">Latest output</h3>
        {!latestJob ? (
          <EmptyState compact icon={<Terminal />} title="No output" description="Run a check to see its command and output here." />
        ) : (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border border-border-subtle bg-surface-terminal">
            <div className="flex items-center gap-2 border-b border-border-subtle px-2 py-1 font-mono text-2xs text-fg-subtle">
              <Terminal className="size-3" aria-hidden="true" />
              <span className="truncate">{latestJob.command ?? latestJob.taskType}</span>
              {latestJob.exitCode !== null && latestJob.exitCode !== undefined ? (
                <span className={cn("ml-auto", latestJob.exitCode === 0 ? "text-success" : "text-danger")}>exit {latestJob.exitCode}</span>
              ) : null}
            </div>
            <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap p-2 font-mono text-2xs leading-relaxed text-fg-muted">
              {latestJob.output?.trim() ? latestJob.output : "(no output)"}
            </pre>
          </div>
        )}
      </section>
    </div>
  );
};

function Kpi({ label, value, tone }: { label: string; value: string; tone: string }): JSX.Element {
  return (
    <div className="rounded-md border border-border-subtle bg-surface-raised px-3 py-2">
      <div className="text-label">{label}</div>
      <div className={cn("mt-0.5 text-lg font-semibold capitalize tabular-nums", tone)}>{value}</div>
    </div>
  );
}
