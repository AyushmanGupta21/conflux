import * as React from "react";
import { Group, Panel, Separator, type GroupProps, type PanelProps, type SeparatorProps } from "react-resizable-panels";
import { cn } from "../../lib/cn";

/**
 * Resizable layout primitives (TASK-RENDER-005) over react-resizable-panels v4.
 *
 *  <ResizablePanelGroup orientation="horizontal" defaultLayout={{ sidebar: 20, main: 80 }}>
 *    <ResizablePanel id="sidebar" minSize={180} collapsible />
 *    <ResizableHandle />
 *    <ResizablePanel id="main" />
 *  </ResizablePanelGroup>
 *
 * The handle renders as a 1px sash whose hit area is 7px wide; it highlights on
 * hover / drag / keyboard focus, matching VS Code's sash behaviour.
 */
export function ResizablePanelGroup({ className, ...props }: GroupProps): JSX.Element {
  return <Group className={cn("flex h-full w-full min-h-0 min-w-0", className)} {...props} />;
}

export const ResizablePanel = React.forwardRef<HTMLDivElement, PanelProps>(({ className, ...props }, ref) => (
  <Panel elementRef={ref} className={cn("min-h-0 min-w-0", className)} {...props} />
));
ResizablePanel.displayName = "ResizablePanel";

export function ResizableHandle({ className, ...props }: SeparatorProps): JSX.Element {
  return (
    <Separator
      className={cn(
        "group/sash relative z-[1] shrink-0 bg-border-subtle transition-ui outline-none",
        // orientation is set on the parent group; the library sets aria-orientation on the separator
        "aria-[orientation=vertical]:w-px aria-[orientation=vertical]:h-full",
        "aria-[orientation=horizontal]:h-px aria-[orientation=horizontal]:w-full",
        // enlarge the hit target without affecting layout
        "after:absolute after:content-['']",
        "aria-[orientation=vertical]:after:inset-y-0 aria-[orientation=vertical]:after:-left-[3px] aria-[orientation=vertical]:after:w-[7px] aria-[orientation=vertical]:after:cursor-col-resize",
        "aria-[orientation=horizontal]:after:inset-x-0 aria-[orientation=horizontal]:after:-top-[3px] aria-[orientation=horizontal]:after:h-[7px] aria-[orientation=horizontal]:after:cursor-row-resize",
        // state styling via data-separator="hover" | "active" | "focus" | "inactive" | "disabled"
        "data-[separator=hover]:bg-primary data-[separator=active]:bg-primary data-[separator=focus]:bg-primary",
        "data-[separator=hover]:delay-150",
        className,
      )}
      {...props}
    />
  );
}

/** Standard panel chrome: header (34px) + scrolling content + optional footer. */
export function PanelHeader({
  className,
  title,
  actions,
  children,
  ...props
}: React.HTMLAttributes<HTMLDivElement> & { title?: React.ReactNode; actions?: React.ReactNode }): JSX.Element {
  return (
    <div
      className={cn(
        "flex h-[var(--shell-panel-header-height)] shrink-0 items-center gap-2 border-b border-border-subtle px-3",
        className,
      )}
      {...props}
    >
      {title ? <h2 className="text-label max-w-[60%] shrink-0 truncate">{title}</h2> : null}
      {children}
      {actions ? <div className="ml-auto flex shrink-0 items-center gap-0.5">{actions}</div> : null}
    </div>
  );
}

export function PanelContent({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element {
  return <div className={cn("min-h-0 flex-1 overflow-auto", className)} {...props} />;
}

export function PanelFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>): JSX.Element {
  return (
    <div className={cn("flex shrink-0 items-center gap-2 border-t border-border-subtle px-3 py-2", className)} {...props} />
  );
}
