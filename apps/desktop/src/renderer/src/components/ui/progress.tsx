import * as React from "react";
import * as ProgressPrimitive from "@radix-ui/react-progress";
import { cn } from "../../lib/cn";

export interface ProgressProps extends React.ComponentPropsWithoutRef<typeof ProgressPrimitive.Root> {
  value?: number | null | undefined;
  tone?: "primary" | "live" | "agent" | "warn" | "danger" | "success";
  /** Shows a sliding bar when `value` is null/undefined. */
  indeterminate?: boolean;
}

const toneClass: Record<NonNullable<ProgressProps["tone"]>, string> = {
  primary: "bg-primary",
  live: "bg-live",
  agent: "bg-agent",
  warn: "bg-warn",
  danger: "bg-danger",
  success: "bg-success",
};

export const Progress = React.forwardRef<React.ElementRef<typeof ProgressPrimitive.Root>, ProgressProps>(
  ({ className, value, tone = "primary", indeterminate, ...props }, ref) => {
    const isIndeterminate = indeterminate || value === null || value === undefined;
    return (
      <ProgressPrimitive.Root
        ref={ref}
        className={cn("relative h-1 w-full overflow-hidden rounded-pill bg-surface-sunken", className)}
        value={isIndeterminate ? undefined : value}
        {...props}
      >
        {isIndeterminate ? (
          <div
            className={cn("h-full w-1/3 rounded-pill", toneClass[tone])}
            style={{ animation: "cx-progress-indeterminate 1.4s var(--ease-standard) infinite" }}
          />
        ) : (
          <ProgressPrimitive.Indicator
            className={cn("h-full rounded-pill transition-[width] duration-[var(--duration-standard)]", toneClass[tone])}
            style={{ width: `${Math.max(0, Math.min(100, value ?? 0))}%` }}
          />
        )}
      </ProgressPrimitive.Root>
    );
  },
);
Progress.displayName = "Progress";
