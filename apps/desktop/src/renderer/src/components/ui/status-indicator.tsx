import * as React from "react";
import {
  Circle,
  CircleDashed,
  Loader2,
  Clock,
  ShieldAlert,
  Ban,
  FlaskConical,
  CheckCircle2,
  XCircle,
  Square,
  type LucideIcon,
} from "lucide-react";
import { cn } from "../../lib/cn";

/**
 * Agent / run status visual language (TASK-DESIGN-003, docs/ui-ux.md §62, §113).
 *
 * Every status has THREE independent channels so it never relies on color alone:
 *   1. color tone      (teal live, blue waiting, amber attention, coral error, green verified, gray inactive)
 *   2. distinct glyph  (filled/dashed circle, spinner, clock, shield, ban, flask, check, x, square)
 *   3. text label      (always rendered or exposed to assistive tech)
 * Motion: "working" pulses softly, "verifying" spins; everything else is static.
 */
export type AgentVisualStatus =
  | "idle"
  | "planning"
  | "working"
  | "waiting"
  | "approval"
  | "blocked"
  | "verifying"
  | "completed"
  | "failed"
  | "stopped";

export interface StatusSpec {
  label: string;
  tone: "neutral" | "live" | "info" | "agent" | "warn" | "danger" | "success";
  icon: LucideIcon;
  motion: "none" | "pulse" | "spin";
}

export const STATUS_SPECS: Record<AgentVisualStatus, StatusSpec> = {
  idle: { label: "Idle", tone: "neutral", icon: Circle, motion: "none" },
  planning: { label: "Planning", tone: "agent", icon: CircleDashed, motion: "pulse" },
  working: { label: "Working", tone: "live", icon: Loader2, motion: "spin" },
  waiting: { label: "Waiting", tone: "info", icon: Clock, motion: "none" },
  approval: { label: "Needs approval", tone: "warn", icon: ShieldAlert, motion: "pulse" },
  blocked: { label: "Blocked", tone: "warn", icon: Ban, motion: "none" },
  verifying: { label: "Verifying", tone: "agent", icon: FlaskConical, motion: "pulse" },
  completed: { label: "Completed", tone: "success", icon: CheckCircle2, motion: "none" },
  failed: { label: "Failed", tone: "danger", icon: XCircle, motion: "none" },
  stopped: { label: "Stopped", tone: "neutral", icon: Square, motion: "none" },
};

/** Map runtime run/agent status strings onto the visual language. */
export function toVisualStatus(status: string | null | undefined): AgentVisualStatus {
  switch (status) {
    case "running":
    case "working":
    case "busy":
      return "working";
    case "planning":
      return "planning";
    case "waiting_approval":
    case "approval":
      return "approval";
    case "waiting":
    case "paused":
      return "waiting";
    case "blocked":
      return "blocked";
    case "verifying":
    case "testing":
      return "verifying";
    case "completed":
    case "succeeded":
    case "passed":
      return "completed";
    case "failed":
    case "error":
      return "failed";
    case "stopped":
    case "cancelled":
      return "stopped";
    default:
      return "idle";
  }
}

const toneText: Record<StatusSpec["tone"], string> = {
  neutral: "text-neutral",
  live: "text-live",
  info: "text-info",
  agent: "text-agent",
  warn: "text-warn",
  danger: "text-danger",
  success: "text-success",
};

export interface StatusIconProps extends React.HTMLAttributes<HTMLSpanElement> {
  status: AgentVisualStatus | string;
  size?: "xs" | "sm" | "md";
  /** Render the label after the icon. Otherwise it is exposed as sr-only text. */
  showLabel?: boolean;
  /** Override label text (e.g. "Working · 3 files"). */
  label?: string | undefined;
  /** Extra classes for the visible label, e.g. a muted label next to a colored glyph. */
  labelClassName?: string | undefined;
}

export function StatusIcon({ status, size = "sm", showLabel = false, label, labelClassName, className, ...props }: StatusIconProps): JSX.Element {
  const visual = STATUS_SPECS[status as AgentVisualStatus] ? (status as AgentVisualStatus) : toVisualStatus(status);
  const spec = STATUS_SPECS[visual];
  const Icon = spec.icon;
  const text = label ?? spec.label;
  return (
    <span
      data-status={visual}
      className={cn("inline-flex items-center gap-1.5 align-middle", toneText[spec.tone], className)}
      {...props}
    >
      <Icon
        aria-hidden="true"
        className={cn(
          "shrink-0",
          size === "xs" && "size-3",
          size === "sm" && "size-3.5",
          size === "md" && "size-4",
          spec.motion === "pulse" && "animate-pulse-soft",
          spec.motion === "spin" && "animate-spin-slow",
          visual === "idle" && "fill-current opacity-60",
        )}
      />
      {showLabel ? <span className={cn("text-xs font-medium", labelClassName)}>{text}</span> : <span className="sr-only-a11y">{text}</span>}
    </span>
  );
}

/** Tiny dot used in dense rows (file tree, tabs). Still carries sr-only text. */
export function StatusDot({ status, className, label }: { status: string; className?: string; label?: string }): JSX.Element {
  const visual = toVisualStatus(status);
  const spec = STATUS_SPECS[visual];
  const bg: Record<StatusSpec["tone"], string> = {
    neutral: "bg-neutral",
    live: "bg-live",
    info: "bg-info",
    agent: "bg-agent",
    warn: "bg-warn",
    danger: "bg-danger",
    success: "bg-success",
  };
  return (
    <span
      data-status={visual}
      className={cn(
        "inline-block size-1.5 shrink-0 rounded-pill",
        bg[spec.tone],
        spec.motion !== "none" && "animate-pulse-soft",
        className,
      )}
      role="img"
      aria-label={label ?? spec.label}
    />
  );
}
