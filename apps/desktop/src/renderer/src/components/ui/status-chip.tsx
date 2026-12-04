import * as React from "react";
import { Check, X } from "lucide-react";
import { cn } from "../../lib/cn";
import { STATUS_SPECS, toVisualStatus, type AgentVisualStatus } from "./status-indicator";

/**
 * Status chip (the website's StatusChip): a small pill with a tinted background, a coloured dot
 * and the label. Working and Verifying get a pulsing ring around the dot (off for reduced
 * motion); Done shows a check and Failed a cross, so the state never rests on colour alone.
 * Colours are theme-aware (`.status-chip[data-tone]` in styles.css).
 */
export type ChipTone = "working" | "waiting" | "verifying" | "done" | "ready" | "idle" | "failed" | "offline";

const VISUAL_TONE: Record<AgentVisualStatus, ChipTone> = {
  idle: "idle",
  planning: "working",
  working: "working",
  waiting: "waiting",
  approval: "waiting",
  blocked: "waiting",
  verifying: "verifying",
  completed: "done",
  failed: "failed",
  stopped: "ready",
};

/** Chip labels follow the status language, except a finished run reads "Done" as on the website. */
const VISUAL_LABEL: Partial<Record<AgentVisualStatus, string>> = { completed: "Done" };

export function chipToneFor(status: AgentVisualStatus | string): ChipTone {
  const visual = STATUS_SPECS[status as AgentVisualStatus] ? (status as AgentVisualStatus) : toVisualStatus(status);
  return VISUAL_TONE[visual];
}

export function chipLabelFor(status: AgentVisualStatus | string): string {
  const visual = STATUS_SPECS[status as AgentVisualStatus] ? (status as AgentVisualStatus) : toVisualStatus(status);
  return VISUAL_LABEL[visual] ?? STATUS_SPECS[visual].label;
}

export interface StatusChipProps extends React.HTMLAttributes<HTMLSpanElement> {
  tone: ChipTone;
  label: string;
}

export const StatusChip = React.forwardRef<HTMLSpanElement, StatusChipProps>(({ tone, label, className, ...props }, ref) => {
  const pulse = tone === "working" || tone === "verifying";
  return (
    <span ref={ref} data-tone={tone} className={cn("status-chip", className)} {...props}>
      {tone === "done" ? (
        <Check className="status-chip-glyph" aria-hidden="true" strokeWidth={2.5} />
      ) : tone === "failed" ? (
        <X className="status-chip-glyph" aria-hidden="true" strokeWidth={2.5} />
      ) : (
        <span className="status-chip-dot" aria-hidden="true">
          {pulse ? <span className="status-chip-ring" /> : null}
        </span>
      )}
      <span className="truncate">{label}</span>
    </span>
  );
});
StatusChip.displayName = "StatusChip";

/** A chip for an agent/run status string (runtime or visual), with the status language's label. */
export function AgentStatusChip({ status, label, ...props }: Omit<StatusChipProps, "tone" | "label"> & { status: string; label?: string }): JSX.Element {
  const visual = STATUS_SPECS[status as AgentVisualStatus] ? (status as AgentVisualStatus) : toVisualStatus(status);
  return <StatusChip tone={VISUAL_TONE[visual]} label={label ?? chipLabelFor(visual)} data-status={visual} {...props} />;
}
