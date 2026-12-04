import * as React from "react";
import { cn } from "../../lib/cn";

export interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, "size"> {
  size?: "sm" | "md";
  /** Leading icon slot. */
  leading?: React.ReactNode;
  /** Trailing slot (icon, kbd, button). */
  trailing?: React.ReactNode;
  invalid?: boolean;
}

export const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, size = "md", leading, trailing, invalid, type = "text", ...props }, ref) => {
    const control = (
      <input
        ref={ref}
        type={type}
        aria-invalid={invalid || undefined}
        className={cn(
          "w-full min-w-0 rounded-[2px] border border-border bg-surface-input text-fg placeholder:text-fg-subtle",
          "focus:border-border-focus focus:outline-none focus:shadow-none focus-visible:shadow-none",
          "disabled:cursor-not-allowed disabled:opacity-50",
          "aria-[invalid=true]:border-danger",
          size === "sm" ? "h-[24px] px-1.5 text-[13px]" : "h-[26px] px-2 text-[13px]",
          leading && (size === "sm" ? "pl-7" : "pl-8"),
          trailing && (size === "sm" ? "pr-7" : "pr-8"),
          className,
        )}
        {...props}
      />
    );
    if (!leading && !trailing) return control;
    return (
      <div className="relative flex w-full items-center">
        {leading ? (
          <span className="pointer-events-none absolute left-2.5 flex items-center text-fg-subtle [&_svg]:size-3.5">
            {leading}
          </span>
        ) : null}
        {control}
        {trailing ? (
          <span className="absolute right-2 flex items-center text-fg-subtle [&_svg]:size-3.5">{trailing}</span>
        ) : null}
      </div>
    );
  },
);
Input.displayName = "Input";

export const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.TextareaHTMLAttributes<HTMLTextAreaElement> & { invalid?: boolean }
>(({ className, invalid, ...props }, ref) => (
  <textarea
    ref={ref}
    aria-invalid={invalid || undefined}
    className={cn(
      "w-full min-w-0 rounded-[2px] border border-border bg-surface-input px-2 py-1 text-[13px] text-fg placeholder:text-fg-subtle",
      "focus:border-border-focus focus:outline-none focus-visible:shadow-none disabled:cursor-not-allowed disabled:opacity-50",
      "aria-[invalid=true]:border-danger resize-y",
      className,
    )}
    {...props}
  />
));
Textarea.displayName = "Textarea";

export function Label({ className, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>): JSX.Element {
  return <label className={cn("block text-[13px] font-semibold text-fg", className)} {...props} />;
}

export function FieldHint({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>): JSX.Element {
  return <p className={cn("text-[12px] text-fg-muted", className)} {...props} />;
}

export function FieldError({ className, ...props }: React.HTMLAttributes<HTMLParagraphElement>): JSX.Element {
  return <p role="alert" className={cn("text-xs text-danger", className)} {...props} />;
}
