import * as React from "react";
import { CircleCheck, CircleX, CircleAlert, CircleSlash, Loader2, ChevronDown, FlaskConical, Play } from "lucide-react";
import { cn } from "../lib/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { useVerificationStore } from "./verificationStore";

type BadgeStatus = "running" | "passed" | "failed" | "timed_out" | "stale" | "blocked" | "unknown";

const CONFIG: Record<BadgeStatus, { label: string; tone: string; icon: React.ElementType; motion?: string }> = {
  running: { label: "Running checks…", tone: "text-fg-muted [&_svg]:text-[#4aa8e8]", icon: Loader2, motion: "animate-spin-slow" },
  passed: { label: "Checks passed", tone: "text-success", icon: CircleCheck },
  failed: { label: "Checks failed", tone: "text-danger", icon: CircleX },
  // Ran out of time: not a verdict on the code, so amber, not red.
  timed_out: { label: "Checks timed out", tone: "text-warn", icon: CircleAlert },
  stale: { label: "Checks out of date", tone: "text-warn", icon: CircleAlert },
  blocked: { label: "Checks blocked", tone: "text-fg-muted", icon: CircleSlash },
  unknown: { label: "No checks running", tone: "text-fg-muted", icon: CircleCheck },
};

/**
 * Verification status badge (docs/ui-ux.md §135-§139) for the status bar.
 * Icon + text + color; opens a menu to run test / typecheck / lint / build.
 */
/**
 * `team`: the shared plan's verification ("Verifying #2…", then "#2 verified"), shown in place
 * of the local checks' state while it applies (team/TeamVerifyStatus.tsx).
 */
export const VerificationBadge: React.FC<{ onOpenDetails?: () => void; team?: { text: string; state: "running" | "ok" } | null }> = ({ onOpenDetails, team = null }) => {
  const latestJob = useVerificationStore((s) => s.latestJob);
  const isRunning = useVerificationStore((s) => s.isRunning);
  const runVerification = useVerificationStore((s) => s.runVerification);
  const status: BadgeStatus = isRunning ? "running" : ((latestJob?.status as BadgeStatus | undefined) ?? "unknown");
  const local = CONFIG[status] ?? CONFIG.unknown;
  const spec = team ? { ...(team.state === "running" ? CONFIG.running : CONFIG.passed), label: team.text } : local;
  const Icon = spec.icon;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          id="verification-badge-btn"
          data-status={team ? (team.state === "running" ? "running" : "passed") : status}
          data-team={team ? "true" : undefined}
          title={latestJob?.command ? `Command: ${latestJob.command}` : "Click to run verification"}
          className={cn(
            "inline-flex h-full items-center gap-1 rounded-sm px-1.5 text-[11px] transition-ui hover:bg-surface-hover outline-none focus-visible:shadow-[var(--focus-ring)]",
            spec.tone,
          )}
        >
          <Icon className={cn("size-3", spec.motion)} aria-hidden="true" />
          <span>{spec.label}</span>
          <ChevronDown className="size-3 opacity-50" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top">
        <DropdownMenuLabel>Run verification</DropdownMenuLabel>
        <DropdownMenuItem disabled={isRunning} onSelect={() => void runVerification("test")}>
          <FlaskConical /> Run Tests
        </DropdownMenuItem>
        <DropdownMenuItem disabled={isRunning} onSelect={() => void runVerification("typecheck")}>
          <Play /> Run Typecheck
        </DropdownMenuItem>
        <DropdownMenuItem disabled={isRunning} onSelect={() => void runVerification("lint")}>
          <Play /> Run Linter
        </DropdownMenuItem>
        <DropdownMenuItem disabled={isRunning} onSelect={() => void runVerification("build")}>
          <Play /> Run Build
        </DropdownMenuItem>
        {onOpenDetails ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onOpenDetails}>Show verification panel</DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
