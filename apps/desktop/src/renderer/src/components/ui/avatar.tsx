import * as React from "react";
import * as AvatarPrimitive from "@radix-ui/react-avatar";
import { cn } from "../../lib/cn";

/**
 * Avatars (docs/ui-ux.md §59-§61):
 *  - Human: circular, photo or initials, optional presence dot.
 *  - Agent: geometric role mark (rounded-square, generated hue from role), never a cartoon robot.
 */
export const Avatar = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Root> & { size?: "xs" | "sm" | "md" | "lg" }
>(({ className, size = "sm", ...props }, ref) => (
  <AvatarPrimitive.Root
    ref={ref}
    className={cn(
      "relative flex shrink-0 overflow-hidden rounded-pill",
      size === "xs" && "size-[18px] text-[9px]",
      size === "sm" && "size-6 text-[10px]",
      size === "md" && "size-8 text-xs",
      size === "lg" && "size-10 text-sm",
      className,
    )}
    {...props}
  />
));
Avatar.displayName = "Avatar";

export const AvatarImage = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Image>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Image>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Image ref={ref} className={cn("aspect-square size-full object-cover", className)} {...props} />
));
AvatarImage.displayName = "AvatarImage";

export const AvatarFallback = React.forwardRef<
  React.ElementRef<typeof AvatarPrimitive.Fallback>,
  React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Fallback>
>(({ className, ...props }, ref) => (
  <AvatarPrimitive.Fallback
    ref={ref}
    className={cn("flex size-full items-center justify-center rounded-pill border border-border font-semibold text-fg-muted", className)}
    {...props}
  />
));
AvatarFallback.displayName = "AvatarFallback";

function hashHue(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i++) h = (h * 31 + input.charCodeAt(i)) >>> 0;
  return h % 360;
}

export function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

export interface AgentMarkProps extends React.HTMLAttributes<HTMLSpanElement> {
  name: string;
  role?: string | undefined;
  size?: "xs" | "sm" | "md" | "lg";
}

/**
 * Geometric agent mark: a small outlined square with initials (squares = agents, circles =
 * humans). Quiet like VS Code's participant avatars: no fill or gradient; the role-derived hue
 * only tints the outline so agents stay distinguishable.
 */
export function AgentMark({ name, role, size = "sm", className, style, ...props }: AgentMarkProps): JSX.Element {
  const hue = hashHue(role ?? name);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-sm border font-semibold leading-none text-fg-muted",
        size === "xs" && "size-[18px] text-[9px]",
        size === "sm" && "size-6 text-[10px]",
        size === "md" && "size-8 text-xs rounded-md",
        size === "lg" && "size-10 text-sm rounded-md",
        className,
      )}
      style={{ borderColor: `hsl(${hue} 35% 55% / 0.6)`, ...style }}
      {...props}
    >
      {initialsOf(name)}
    </span>
  );
}

const AVATAR_PX = { xs: 18, sm: 24, md: 32, lg: 40 } as const;

/**
 * A person as on the website: a filled circle in their teammate colour (`.remote-hue-N`, the same
 * colour as their cursor, selection and agents) with their initial in dark ink, optionally ringed.
 * Without a colour (`hue` null) it is a quiet neutral circle. A photo, when there is one, wins.
 */
export function PersonAvatar({
  name,
  hue,
  size = 20,
  ring = false,
  src,
  className,
}: {
  name: string;
  hue: number | null;
  size?: number;
  ring?: boolean;
  src?: string | undefined;
  className?: string;
}): JSX.Element {
  const initials = initialsOf(name);
  return (
    <AvatarPrimitive.Root
      aria-hidden="true"
      data-hue={hue ?? undefined}
      className={cn("person-avatar", hue !== null ? `remote-hue-${hue}` : "is-neutral", ring && "has-ring", className)}
      style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.46)) }}
    >
      {src ? <AvatarPrimitive.Image src={src} alt="" className="aspect-square size-full rounded-pill object-cover" /> : null}
      <AvatarPrimitive.Fallback delayMs={src ? 300 : 0}>{size < 24 ? initials.slice(0, 1) : initials}</AvatarPrimitive.Fallback>
    </AvatarPrimitive.Root>
  );
}

/** Human avatar with initials fallback and optional presence dot; filled in their colour when `hue` is given. */
export function HumanAvatar({
  name,
  src,
  presence,
  size = "sm",
  hue,
  ring,
  className,
}: {
  name: string;
  src?: string | undefined;
  presence?: "online" | "away" | "offline" | undefined;
  size?: "xs" | "sm" | "md" | "lg";
  /** Teammate colour index (`teammateHue`); null for a neutral fill. Omitted: outlined initials. */
  hue?: number | null | undefined;
  ring?: boolean | undefined;
  className?: string;
}): JSX.Element {
  return (
    <span className={cn("relative inline-flex", className)}>
      {hue !== undefined ? (
        <PersonAvatar name={name} hue={hue} src={src} size={AVATAR_PX[size]} ring={ring ?? false} />
      ) : (
        <Avatar size={size}>
          {src ? <AvatarImage src={src} alt={name} /> : null}
          <AvatarFallback>{initialsOf(name)}</AvatarFallback>
        </Avatar>
      )}
      {presence ? (
        <span
          role="img"
          aria-label={presence}
          className={cn(
            "absolute -bottom-px -right-px size-2 rounded-pill border border-surface-base",
            presence === "online" && "bg-success",
            presence === "away" && "bg-warn",
            presence === "offline" && "bg-neutral",
          )}
        />
      ) : null}
    </span>
  );
}
