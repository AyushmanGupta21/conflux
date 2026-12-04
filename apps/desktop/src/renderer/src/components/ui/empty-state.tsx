import * as React from "react";
import { cn } from "../../lib/cn";

export interface EmptyStateProps extends React.HTMLAttributes<HTMLDivElement> {
  /** Kept for API compatibility; VS Code-style empty views do not show a decorative icon. */
  icon?: React.ReactNode;
  /** One short sentence, sentence case, e.g. "No agents yet." */
  title: string;
  description?: React.ReactNode;
  /** Primary and secondary actions (buttons stretch to the view width, like VS Code). */
  action?: React.ReactNode;
  tone?: "neutral" | "danger" | "warn";
  compact?: boolean;
}

/**
 * Empty / error state in the style of VS Code's side-bar "welcome views": plain
 * left-aligned text and full-width actions. No icon tiles, no uppercase labels.
 * Error states (tone="danger") say what failed, why, and what to do (docs/ui-ux.md §72).
 */
export function EmptyState({
  icon: _icon,
  title,
  description,
  action,
  tone = "neutral",
  compact = false,
  className,
  ...props
}: EmptyStateProps): JSX.Element {
  return (
    <div
      role={tone === "danger" ? "alert" : undefined}
      className={cn("flex flex-col text-left text-[13px] leading-[1.4]", compact ? "gap-2 px-4 py-3" : "gap-3 px-5 py-4", className)}
      {...props}
    >
      <p className={cn("text-fg", tone === "danger" && "text-danger", tone === "warn" && "text-warn")}>{title}</p>
      {description ? <div className="text-fg-muted">{description}</div> : null}
      {action ? <div className="flex flex-col gap-2 [&>button]:w-full [&>button]:justify-center">{action}</div> : null}
    </div>
  );
}
