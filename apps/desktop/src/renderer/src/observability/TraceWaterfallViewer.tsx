import { useState } from "react";
import { Check, CircleDot, Copy, CornerDownRight, TriangleAlert, X } from "lucide-react";
import type { TelemetrySpan, TelemetryTrace } from "@conflux/ipc";
import { cn } from "../lib/cn";
import { sentenceCase } from "../lib/format";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { EmptyState } from "../components/ui/empty-state";
import { PanelHeader } from "../components/ui/resizable";

interface TraceWaterfallViewerProps {
  trace: TelemetryTrace;
  onClose: () => void;
}

const SPAN_BAR_TONE: Record<TelemetrySpan["status"], string> = {
  error: "bg-danger",
  ok: "bg-success",
  unset: "bg-info",
};

/**
 * Trace waterfall (Section 65, TASK-OBS-022..024): Gantt-style span timeline with a
 * span inspector underneath. Bar offsets/widths are computed per span, so those two
 * values are the only inline styles.
 */
export function TraceWaterfallViewer({ trace, onClose }: TraceWaterfallViewerProps): JSX.Element {
  const [selectedSpanId, setSelectedSpanId] = useState<string | null>(
    trace.spans[0]?.spanId ?? null,
  );
  const [copiedNotification, setCopiedNotification] = useState(false);

  const selectedSpan = trace.spans.find((s) => s.spanId === selectedSpanId) ?? trace.spans[0];
  const traceDuration = Math.max(1, trace.durationMs);

  const handleCopyTraceparent = () => {
    if (!selectedSpan) return;
    const header = `00-${trace.traceId}-${selectedSpan.spanId}-01`;
    void navigator.clipboard.writeText(header);
    setCopiedNotification(true);
    setTimeout(() => setCopiedNotification(false), 2000);
  };

  return (
    <div
      data-testid="trace-waterfall-viewer"
      className="flex h-full min-h-0 flex-col overflow-hidden bg-surface-raised text-sm text-fg animate-fade-in"
    >
      {/* Header */}
      <PanelHeader
        title="Trace Waterfall"
        actions={
          <>
            <Button
              variant="ghost"
              size="xs"
              data-testid="copy-traceparent-btn"
              onClick={handleCopyTraceparent}
              disabled={!selectedSpan}
              className={cn(copiedNotification && "text-success")}
            >
              {copiedNotification ? <Check /> : <Copy />}
              {copiedNotification ? "Copied W3C Header!" : "Copy traceparent"}
            </Button>
            <Tooltip content="Close waterfall">
              <Button variant="ghost" size="icon-sm" data-testid="close-waterfall-btn" aria-label="Close waterfall" onClick={onClose}>
                <X />
              </Button>
            </Tooltip>
          </>
        }
      >
        <Badge tone={trace.hasErrors ? "danger" : "success"}>
          {trace.hasErrors ? <TriangleAlert aria-hidden="true" /> : <Check aria-hidden="true" />}
          {trace.hasErrors ? "Error" : "OK"}
        </Badge>
      </PanelHeader>

      <div className="flex flex-col gap-0.5 border-b border-border-subtle px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span className="truncate font-medium text-fg" title={trace.rootSpanName}>
            {trace.rootSpanName}
          </span>
          <span className="shrink-0 text-xs text-fg-subtle tabular-nums">
            {trace.durationMs}ms ({trace.spanCount} spans)
          </span>
        </div>
        <div className="truncate font-mono text-2xs text-fg-subtle" title={trace.traceId}>
          traceId: {trace.traceId}
        </div>
      </div>

      {/* Timeline Grid Header */}
      <div className="flex shrink-0 items-center border-b border-border-subtle px-3 py-1 text-2xs text-fg-subtle">
        <div className="w-[35%] min-w-[140px] text-label">Span name &amp; attributes</div>
        <div className="relative h-3.5 flex-1 font-mono tabular-nums">
          <span className="absolute left-0">0ms</span>
          <span className="absolute left-1/4">{Math.round(traceDuration * 0.25)}ms</span>
          <span className="absolute left-1/2">{Math.round(traceDuration * 0.5)}ms</span>
          <span className="absolute left-3/4">{Math.round(traceDuration * 0.75)}ms</span>
          <span className="absolute right-0">{traceDuration}ms</span>
        </div>
      </div>

      {/* Gantt / Waterfall Spans List */}
      <div
        data-testid="waterfall-spans-list"
        role="listbox"
        aria-label="Spans"
        className="min-h-0 flex-[1_1_55%] overflow-y-auto border-b border-border-subtle"
      >
        {trace.spans.length === 0 ? (
          <EmptyState compact icon={<CircleDot />} title="No spans" description="This trace has no recorded spans." />
        ) : null}
        {trace.spans.map((span) => {
          const isSelected = selectedSpan?.spanId === span.spanId;
          const offsetMs = Math.max(0, span.startTime - trace.startTime);
          const leftPercent = Math.min(99, (offsetMs / traceDuration) * 100);
          const duration = span.durationMs ?? (span.endTime ? span.endTime - span.startTime : 1);
          const widthPercent = Math.max(1.5, Math.min(100 - leftPercent, (duration / traceDuration) * 100));

          return (
            <div
              key={span.spanId}
              role="option"
              aria-selected={isSelected}
              tabIndex={0}
              data-testid={`waterfall-span-row-${span.spanId}`}
              onClick={() => setSelectedSpanId(span.spanId)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setSelectedSpanId(span.spanId);
                }
              }}
              className={cn(
                "flex h-7 cursor-pointer items-center border-b border-border-subtle px-3 transition-ui outline-none",
                "focus-visible:shadow-[inset_var(--focus-ring)]",
                isSelected ? "bg-surface-selected" : "hover:bg-surface-hover",
              )}
            >
              {/* Span Title & Meta */}
              <div className={cn("flex w-[35%] min-w-[140px] items-center gap-1.5 overflow-hidden whitespace-nowrap", span.parentSpanId && "pl-4")}>
                {span.parentSpanId ? (
                  <CornerDownRight className="size-3 shrink-0 text-fg-subtle" aria-label="Child span" />
                ) : (
                  <CircleDot className="size-3 shrink-0 text-fg-subtle" aria-label="Root span" />
                )}
                <span
                  className={cn(
                    "truncate font-mono text-xs",
                    isSelected ? "font-semibold" : "font-normal",
                    span.status === "error" ? "text-danger" : "text-fg",
                  )}
                  title={span.name}
                >
                  {span.name}
                </span>
                <Badge tone="outline" size="sm" className="shrink-0 normal-case">
                  {span.kind}
                </Badge>
              </div>

              {/* Waterfall Timeline Bar (dynamic geometry stays inline) */}
              <div className="relative flex h-[18px] flex-1 items-center">
                <div
                  className={cn("absolute h-3 rounded-sm opacity-85", SPAN_BAR_TONE[span.status] ?? "bg-info")}
                  style={{ left: `${leftPercent}%`, width: `${widthPercent}%` }}
                  aria-hidden="true"
                />
                <span
                  className="absolute whitespace-nowrap font-mono text-2xs text-fg-subtle tabular-nums"
                  style={{ left: `calc(${leftPercent + widthPercent}% + 6px)` }}
                >
                  {duration}ms
                </span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Selected Span Detail Pane */}
      {selectedSpan && (
        <div
          data-testid="waterfall-span-detail"
          className="flex min-h-0 flex-[1_1_45%] flex-col gap-2 overflow-y-auto bg-surface-base px-3 py-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-md font-semibold text-fg" title={selectedSpan.name}>
              Span: {selectedSpan.name}
            </span>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 text-xs font-semibold",
                selectedSpan.status === "error" ? "text-danger" : selectedSpan.status === "ok" ? "text-success" : "text-fg-muted",
              )}
            >
              {selectedSpan.status === "error" ? <TriangleAlert className="size-3" aria-hidden="true" /> : <Check className="size-3" aria-hidden="true" />}
              Status: {sentenceCase(selectedSpan.status)}
            </span>
          </div>

          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
            <div className="min-w-0">
              <dt className="inline text-fg-subtle">Span ID: </dt>
              <dd className="inline break-all font-mono text-fg">{selectedSpan.spanId}</dd>
            </div>
            <div className="min-w-0">
              <dt className="inline text-fg-subtle">Parent Span ID: </dt>
              <dd className="inline break-all font-mono text-fg">{selectedSpan.parentSpanId ?? "None (Root)"}</dd>
            </div>
            <div className="min-w-0">
              <dt className="inline text-fg-subtle">Start Time: </dt>
              <dd className="inline font-mono text-fg tabular-nums">{new Date(selectedSpan.startTime).toISOString()}</dd>
            </div>
            <div className="min-w-0">
              <dt className="inline text-fg-subtle">Duration: </dt>
              <dd className="inline font-mono text-fg tabular-nums">{selectedSpan.durationMs ?? 0}ms</dd>
            </div>
          </dl>

          {selectedSpan.errorMessage && (
            <p role="alert" className="flex items-start gap-1.5 rounded-md border border-danger/40 bg-danger-bg px-2 py-1.5 text-xs text-danger">
              <TriangleAlert className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
              <span>
                <strong>Error: </strong> {selectedSpan.errorMessage}
              </span>
            </p>
          )}

          {/* Attributes */}
          <div className="flex flex-col gap-1">
            <span className="text-label">Attributes</span>
            <pre className="m-0 max-h-[120px] overflow-y-auto rounded-sm border border-border-subtle bg-surface-sunken p-1.5 font-mono text-2xs text-fg-muted">
              {JSON.stringify(selectedSpan.attributes, null, 2)}
            </pre>
          </div>

          {/* Events */}
          {selectedSpan.events.length > 0 && (
            <div className="flex flex-col gap-1">
              <span className="text-label">Span Events ({selectedSpan.events.length})</span>
              <ul className="flex flex-col gap-1">
                {selectedSpan.events.map((ev, i) => (
                  <li
                    key={i}
                    className="flex items-center justify-between gap-2 rounded-sm bg-surface-sunken px-1.5 py-1 text-xs"
                  >
                    <span className="truncate text-info">{ev.name}</span>
                    <span className="shrink-0 font-mono text-2xs text-fg-subtle tabular-nums">+{ev.timestamp - selectedSpan.startTime}ms</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
