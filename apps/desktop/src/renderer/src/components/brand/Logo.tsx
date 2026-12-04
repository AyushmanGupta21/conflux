import { cn } from "../../lib/cn";

/**
 * The CONFLUX mark (same drawing as the website's): three coloured streams, amber, agent purple
 * and sky, converging into one. The joined stream takes the current text colour, so it reads on
 * the dark and the light theme.
 */
export function Mark({ size = 16, className, strokeWidth = 2 }: { size?: number; className?: string; strokeWidth?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden="true" className={cn("shrink-0 text-fg-strong", className)}>
      <path d="M3 5.5C10.5 5.5 12.5 14 18.5 14" stroke="#e8a33d" strokeWidth={strokeWidth} strokeLinecap="round" />
      <path d="M3 14H18.5" stroke="#b180d7" strokeWidth={strokeWidth} strokeLinecap="round" />
      <path d="M3 22.5C10.5 22.5 12.5 14 18.5 14" stroke="#4aa8e8" strokeWidth={strokeWidth} strokeLinecap="round" />
      <path d="M18.5 14H25" stroke="currentColor" strokeWidth={strokeWidth * 1.3} strokeLinecap="round" />
      <circle cx="18.5" cy="14" r="2.4" fill="currentColor" />
    </svg>
  );
}

/** Mark + letter-spaced name, as in the website's header. */
export function Wordmark({ className, size = 22, textClassName }: { className?: string; size?: number; textClassName?: string }): JSX.Element {
  return (
    <span className={cn("inline-flex items-center gap-2.5", className)}>
      <Mark size={size} />
      <span className={cn("text-[13px] font-semibold tracking-[0.32em] text-fg-strong", textClassName)}>CONFLUX</span>
    </span>
  );
}
