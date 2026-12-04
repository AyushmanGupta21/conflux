import * as React from "react";
import { cn } from "../../lib/cn";

/** Keyboard shortcut chip. Accepts "Ctrl+Shift+P" and renders each key separately. */
export function Kbd({ children, className, ...props }: React.HTMLAttributes<HTMLElement>): JSX.Element {
  const keys = typeof children === "string" ? children.split("+") : [children];
  return (
    <kbd
      className={cn("inline-flex items-center gap-0.5 font-sans text-[10px] font-medium text-fg-subtle", className)}
      {...props}
    >
      {keys.map((key, index) => (
        <React.Fragment key={index}>
          <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-sm border border-border bg-surface-raised px-1 leading-none">
            {key}
          </span>
        </React.Fragment>
      ))}
    </kbd>
  );
}
