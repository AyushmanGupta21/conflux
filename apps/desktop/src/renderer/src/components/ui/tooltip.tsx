import * as React from "react";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { cn } from "../../lib/cn";
import { Kbd } from "./kbd";

/**
 * Tooltip (Radix). Rules per docs/ui-ux.md §68: explain icon-only actions,
 * technical terms and shortcuts; never carry essential information.
 */
export const TooltipProvider = TooltipPrimitive.Provider;
export const TooltipRoot = TooltipPrimitive.Root;
export const TooltipTrigger = TooltipPrimitive.Trigger;

export const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 6, ...props }, ref) => (
  <TooltipPrimitive.Portal>
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      className={cn(
        "z-[65] max-w-xs rounded-md border border-border bg-surface-overlay px-2 py-1 text-xs text-fg shadow-popover",
        "animate-fade-in select-none",
        className,
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
));
TooltipContent.displayName = "TooltipContent";

export interface TooltipProps {
  content: React.ReactNode;
  /** Optional keyboard shortcut rendered as a <kbd> after the label. */
  shortcut?: string | undefined;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  children: React.ReactElement;
  delayDuration?: number;
  disabled?: boolean;
  /**
   * Keeps the tooltip closed without unmounting its trigger, e.g. while the trigger's own menu
   * is open (a tooltip over the menu would cover its items).
   */
  suppressed?: boolean;
}

/** Convenience wrapper: `<Tooltip content="Open folder" shortcut="Ctrl+O"><Button/></Tooltip>` */
export function Tooltip({
  content,
  shortcut,
  side = "bottom",
  align = "center",
  children,
  delayDuration = 350,
  disabled = false,
  suppressed = false,
}: TooltipProps): JSX.Element {
  if (disabled) return children;
  return (
    <TooltipPrimitive.Root delayDuration={delayDuration} {...(suppressed ? { open: false } : {})}>
      <TooltipPrimitive.Trigger asChild>{children}</TooltipPrimitive.Trigger>
      <TooltipContent side={side} align={align}>
        <span className="inline-flex items-center gap-2">
          <span>{content}</span>
          {shortcut ? <Kbd>{shortcut}</Kbd> : null}
        </span>
      </TooltipContent>
    </TooltipPrimitive.Root>
  );
}
