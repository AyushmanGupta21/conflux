import * as React from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import { cn } from "../../lib/cn";

/**
 * Tabs (Radix). Two visual styles:
 *  - "line"   : underline tabs for panel headers (Terminal / Problems / Output)
 *  - "pill"   : segmented control for compact switches
 */
/**
 * Manual activation: a tab is selected by click, Enter or Space; arrow keys only move
 * focus. With Radix's default (automatic) activation, a tab that merely *receives*
 * focus selects itself, so focus restored after closing a dialog or the command
 * palette would silently undo the user's navigation.
 */
export const Tabs = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Root>
>(({ activationMode = "manual", ...props }, ref) => <TabsPrimitive.Root ref={ref} activationMode={activationMode} {...props} />);
Tabs.displayName = "Tabs";

export const TabsList = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.List> & { appearance?: "line" | "pill" }
>(({ className, appearance = "line", ...props }, ref) => (
  <TabsPrimitive.List
    ref={ref}
    data-appearance={appearance}
    className={cn(
      "inline-flex items-center",
      appearance === "line" && "flex-wrap gap-x-1",
      appearance === "pill" && "h-7 gap-0.5 rounded-md bg-surface-sunken p-0.5",
      className,
    )}
    {...props}
  />
));
TabsList.displayName = "TabsList";

export const TabsTrigger = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Trigger>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Trigger
    ref={ref}
    className={cn(
      "group/tab relative inline-flex h-8 select-none items-center gap-1.5 whitespace-nowrap px-2.5 text-sm font-medium text-fg-muted transition-ui outline-none",
      "hover:text-fg data-[state=active]:text-fg disabled:pointer-events-none disabled:opacity-50",
      // line appearance: underline indicator
      "[[data-appearance=line]_&]:after:absolute [[data-appearance=line]_&]:after:inset-x-2 [[data-appearance=line]_&]:after:bottom-0 [[data-appearance=line]_&]:after:h-0.5 [[data-appearance=line]_&]:after:rounded-full [[data-appearance=line]_&]:after:bg-transparent [[data-appearance=line]_&]:after:transition-ui [[data-appearance=line]_&]:data-[state=active]:after:bg-primary",
      // pill appearance
      "[[data-appearance=pill]_&]:h-6 [[data-appearance=pill]_&]:rounded-sm [[data-appearance=pill]_&]:px-2 [[data-appearance=pill]_&]:text-xs [[data-appearance=pill]_&]:data-[state=active]:bg-surface-floating [[data-appearance=pill]_&]:data-[state=active]:shadow-subtle",
      "focus-visible:shadow-[var(--focus-ring)]",
      className,
    )}
    {...props}
  />
));
TabsTrigger.displayName = "TabsTrigger";

export const TabsContent = React.forwardRef<
  React.ElementRef<typeof TabsPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
  <TabsPrimitive.Content ref={ref} className={cn("outline-none", className)} {...props} />
));
TabsContent.displayName = "TabsContent";
