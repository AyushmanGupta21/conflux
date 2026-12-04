import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";
import { cn } from "../../lib/cn";

/**
 * CONFLUX Button (shadcn/ui pattern, CONFLUX tokens).
 *
 * Variants map to product semantics, not raw colors:
 *  - primary:     the one main action on a surface (teal)
 *  - secondary:   neutral raised action
 *  - ghost:       quiet toolbar/inline action
 *  - outline:     bordered neutral action
 *  - danger:      destructive (coral) — visually separated from the rest
 *  - success:     confirm/approve (green)
 *  - link:        inline text action
 */
const buttonVariants = cva(
  [
    "inline-flex items-center justify-center gap-1.5 whitespace-nowrap select-none",
    "rounded-[2px] font-normal",
    "disabled:pointer-events-none disabled:opacity-50",
    "[&_svg]:pointer-events-none [&_svg]:shrink-0",
  ],
  {
    variants: {
      variant: {
        primary: "bg-primary text-primary-fg hover:bg-primary-hover active:bg-primary-active",
        secondary: "bg-surface-input text-fg hover:bg-surface-active",
        ghost: "rounded-[5px] bg-transparent text-fg-muted hover:bg-surface-hover hover:text-fg active:bg-surface-active",
        outline: "bg-transparent text-fg border border-border hover:bg-surface-hover hover:border-border-strong",
        danger: "bg-danger-bg text-danger border border-transparent hover:border-danger/50 active:bg-danger/20",
        success: "bg-success-bg text-success border border-transparent hover:border-success/50 active:bg-success/20",
        link: "bg-transparent text-fg-link underline-offset-4 hover:underline px-0 h-auto",
      },
      size: {
        xs: "h-[22px] px-2 text-[12px] [&_svg]:size-3.5",
        sm: "h-[26px] px-3 text-[13px] [&_svg]:size-4",
        md: "h-[28px] px-3.5 text-[13px] [&_svg]:size-4",
        lg: "h-[32px] px-4 text-[13px] [&_svg]:size-4",
        icon: "h-[26px] w-[26px] p-0 [&_svg]:size-4",
        "icon-sm": "h-[22px] w-[22px] p-0 [&_svg]:size-4",
        "icon-lg": "h-9 w-9 p-0 [&_svg]:size-5",
      },
    },
    defaultVariants: {
      variant: "secondary",
      size: "md",
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  /** Render as the child element (Radix Slot) — useful for links/menu triggers. */
  asChild?: boolean;
  /** Shows a spinner and disables interaction. */
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, loading = false, disabled, children, type, ...props }, ref) => {
    if (asChild) {
      // Radix Slot requires exactly one child element: no spinner, no extra nodes.
      return (
        <Slot ref={ref} className={cn(buttonVariants({ variant, size }), className)} aria-busy={loading || undefined} {...props}>
          {children}
        </Slot>
      );
    }
    return (
      <button
        ref={ref}
        type={type ?? "button"}
        className={cn(buttonVariants({ variant, size }), className)}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        {...props}
      >
        {loading ? <Loader2 className="animate-spin-slow" aria-hidden="true" /> : null}
        {children}
      </button>
    );
  },
);
Button.displayName = "Button";

export { buttonVariants };
