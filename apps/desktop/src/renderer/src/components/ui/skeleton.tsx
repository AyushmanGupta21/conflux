import * as React from "react";
import { cn } from "../../lib/cn";

/** Skeleton block — compose into shapes that resemble the real layout (docs/ui-ux.md §71). */
export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element {
  return <div aria-hidden="true" className={cn("rounded-sm animate-shimmer", className)} {...props} />;
}

/** N text lines of varied width. */
export function SkeletonLines({ lines = 3, className }: { lines?: number; className?: string }): JSX.Element {
  const widths = ["w-11/12", "w-9/12", "w-10/12", "w-7/12", "w-8/12"];
  return (
    <div className={cn("flex flex-col gap-2", className)} role="status" aria-label="Loading">
      {Array.from({ length: lines }).map((_, i) => (
        <Skeleton key={i} className={cn("h-3", widths[i % widths.length])} />
      ))}
    </div>
  );
}

/** Rows that resemble list items (file rows, agent rows, task rows). */
export function SkeletonRows({ rows = 6, className }: { rows?: number; className?: string }): JSX.Element {
  return (
    <div className={cn("flex flex-col gap-1.5 p-2", className)} role="status" aria-label="Loading">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-2">
          <Skeleton className="size-4 rounded-sm" />
          <Skeleton className={cn("h-3", i % 3 === 0 ? "w-2/3" : i % 3 === 1 ? "w-1/2" : "w-3/4")} />
        </div>
      ))}
    </div>
  );
}
