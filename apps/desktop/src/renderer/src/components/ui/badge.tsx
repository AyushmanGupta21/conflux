import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/cn";

/**
 * Badge (docs/ui-ux.md §58): categories status / role / provider / severity / scope.
 *
 * Quiet, VS Code-like: sentence-case text, no fill. The tone colors the text and a hairline
 * outline so meaning survives without shouting; neutral/outline stay muted. Pair with text or
 * an icon; never rely on the color alone. Count bubbles are `CountBadge`.
 */
const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-sm border bg-transparent px-1.5 text-[11px] font-normal leading-none whitespace-nowrap [&_svg]:size-3",
  {
    variants: {
      tone: {
        neutral: "text-fg-muted border-border",
        live: "text-live border-live/40",
        info: "text-info border-info/40",
        agent: "text-agent border-agent/40",
        warn: "text-warn border-warn/45",
        danger: "text-danger border-danger/45",
        success: "text-success border-success/40",
        outline: "text-fg-muted border-border",
      },
      size: {
        sm: "h-4 px-1 text-2xs",
        md: "h-[18px]",
      },
    },
    defaultVariants: {
      tone: "neutral",
      size: "md",
    },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, tone, size, ...props }: BadgeProps): JSX.Element {
  return <span className={cn(badgeVariants({ tone, size }), className)} {...props} />;
}

export { badgeVariants };

/** Small numeric count pill for attention indicators (docs/ui-ux.md §13). */
export function CountBadge({
  count,
  tone = "neutral",
  className,
  ...props
}: { count: number } & Omit<BadgeProps, "children">): JSX.Element | null {
  if (count <= 0) return null;
  return (
    <span
      className={cn(
        "inline-flex min-w-4 h-4 items-center justify-center rounded-pill px-1 text-[10px] font-semibold tabular-nums leading-none",
        tone === "danger" && "bg-danger text-fg-inverse",
        tone === "warn" && "bg-warn text-fg-inverse",
        tone === "live" && "bg-live text-fg-inverse",
        tone === "agent" && "bg-agent text-fg-inverse",
        tone === "info" && "bg-info text-fg-inverse",
        tone === "success" && "bg-success text-fg-inverse",
        (tone === "neutral" || tone === "outline") && "bg-neutral text-fg-inverse",
        className,
      )}
      {...props}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}
