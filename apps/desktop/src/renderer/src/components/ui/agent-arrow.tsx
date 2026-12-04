import * as React from "react";
import { cn } from "../../lib/cn";
import "./agent-arrow.css";

/** The agent pointer's arrow (the same path as the editor's agent pointer, `editor/remoteCursors.ts`). */
export const AGENT_ARROW_PATH = "M2.5 1.5v11.2l3.1-2.9 2.2 4.7 2-.9-2.2-4.6h4.3z";

export interface AgentArrowProps extends React.SVGAttributes<SVGSVGElement> {
  /**
   * The owner's colour index (`teammateHue`): the arrow is filled with `.remote-hue-N`. Null
   * fills it with the agent purple (an owner we cannot name).
   */
  hue: number | null;
  /** Pixel size; the website uses 12 in the Team panel and 18 in the editor. */
  size?: number;
}

/**
 * An agent, drawn as the website draws it: a small pointer arrow in its owner's colour with a
 * dark outline. Decorative (the agent's name is always written next to it).
 */
export function AgentArrow({ hue, size = 12, className, style, ...props }: AgentArrowProps): JSX.Element {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      data-hue={hue ?? undefined}
      className={cn("agent-arrow shrink-0", hue !== null ? `remote-hue-${hue}` : "is-agent", className)}
      style={style}
      {...props}
    >
      <path d={AGENT_ARROW_PATH} strokeWidth={1.1} strokeLinejoin="round" />
    </svg>
  );
}
