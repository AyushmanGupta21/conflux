import * as React from "react";
import { Lock } from "lucide-react";
import { cn } from "../lib/cn";
import { Tooltip } from "../components/ui/tooltip";
import { useTeamModel } from "./useTeam";
import { useAgentEdits } from "../editor/sharedBuffers";
import { teammateHue, useTeammateHueVersion } from "../shared/teammateColor";
import { useTeamSignals } from "./teamSignals";
import { firstName } from "./planModel";
import "./fileMarks.css";
import { describeMark, type FileMark } from "./teamModel";

/**
 * Agent decorations on files (docs/plans/multi-device-agents.md, slice 3): the Explorer badge
 * and the editor-tab marker (the breadcrumb row's "An agent is editing X · Follow" hint is in
 * editor/EditorPane.tsx). Teammate strings are React text only.
 */

function MarkList({ marks }: { marks: FileMark[] }): JSX.Element {
  return (
    <span className="flex max-w-[320px] flex-col gap-0.5">
      {marks.map((m) => (
        <span key={m.agentId} className="break-words">
          {describeMark(m)}
        </span>
      ))}
    </span>
  );
}

/** "Refactor API · Bob" (with " (you)" for your own agents), as the website names an agent. */
export function agentTag(mark: Pick<FileMark, "agentName" | "ownerName" | "isMine">): string {
  return `${mark.agentName} · ${firstName(mark.ownerName)}${mark.isMine ? " (you)" : ""}`;
}

/** The mark the lock stands for: a claim, another person's first. */
export function claimMark(marks: readonly FileMark[]): FileMark | null {
  return marks.find((m) => m.claimed && !m.isMine) ?? marks.find((m) => m.claimed) ?? null;
}

/** The website's claim lock: the owner's colour, a 10 px lock on a 13% chip (Explorer) or a 12 px lock (tabs). */
export function ClaimLock({ mark, variant = "explorer", className }: { mark: FileMark; variant?: "explorer" | "tab"; className?: string }): JSX.Element {
  useTeammateHueVersion();
  return (
    <span className={cn("claim-lock", variant === "tab" && "is-tab", `remote-hue-${teammateHue(mark.ownerId)}`, className)} data-owner={mark.ownerId} data-testid={variant === "tab" ? "tab-claim-lock" : "explorer-claim-lock"}>
      <Lock aria-hidden="true" strokeWidth={2.25} />
    </span>
  );
}

/** An agent is editing the file right now: a small agent-purple dot with a pulse (still for reduced motion). */
export function LiveDot({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>): JSX.Element {
  return (
    <span className={cn("live-dot", className)} {...props}>
      <span className="live-dot-ring" aria-hidden="true" />
      <span className="live-dot-core" aria-hidden="true" />
    </span>
  );
}

/** Tooltip: "Claimed by Refactor API · Bob", then each agent on the file in full. */
function MarkTooltip({ marks }: { marks: FileMark[] }): JSX.Element {
  const claim = claimMark(marks);
  return (
    <span className="flex max-w-[320px] flex-col gap-0.5">
      {claim ? <span className="font-medium text-fg-strong">Claimed by {agentTag(claim)}</span> : null}
      <MarkList marks={marks} />
    </span>
  );
}

/**
 * Explorer mark on a file an agent has claimed (the website's claim lock, in the owner's colour)
 * or is on without a claim (the live dot).
 */
export function AgentFileBadge({ marks, className }: { marks: FileMark[]; className?: string }): JSX.Element {
  const claim = claimMark(marks);
  return (
    <Tooltip content={<MarkTooltip marks={marks} />} side="right">
      {/* Empty title: the row's own path tooltip must not stack on top of this one. */}
      <span
        title=""
        className={cn("flex shrink-0 items-center", className)}
        data-testid="explorer-agent-badge"
        data-agents={marks.map((m) => m.agentId).join(" ")}
        data-kind={claim ? "claim" : "live"}
      >
        {claim ? <ClaimLock mark={claim} /> : <LiveDot />}
      </span>
    </Tooltip>
  );
}

/**
 * Editor tab marks, as on the website: a lock in the owner's colour on a claimed file (your own
 * agents' claims too), and a live dot on an inactive tab an agent is editing right now.
 */
export function AgentTabMarker({ relativePath, active = false }: { relativePath: string; active?: boolean }): JSX.Element | null {
  const team = useTeamModel();
  const path = relativePath.replace(/\\/g, "/");
  const marks = team?.marks.get(path) ?? NO_MARKS;
  const claim = claimMark(marks);
  const editedNow = useAgentEdits((s) => !!s.byPath[path]);
  const live = !active && (editedNow || marks.some((m) => m.editing));
  if (!claim && !live) return null;
  return (
    <>
      {claim ? (
        <Tooltip content={`Claimed by ${agentTag(claim)}`}>
          <span title="" className="flex shrink-0 items-center" data-testid="tab-agent-marker" aria-label={describeMark(claim)}>
            <ClaimLock mark={claim} variant="tab" />
          </span>
        </Tooltip>
      ) : null}
      {live ? <LiveDot data-testid="tab-live-dot" role="img" aria-label="An agent is editing this file" /> : null}
    </>
  );
}

const NO_MARKS: FileMark[] = [];

/**
 * "↓ P" on a file that just arrived from a teammate's machine (the website's arrived chip): the
 * sender's colour on 12%, sliding in, for about 3.2 s. Only applied or merged files get one.
 */
export function ArrivedChip({ path, className }: { path: string; className?: string }): JSX.Element | null {
  useTeammateHueVersion();
  const arrival = useTeamSignals((s) => s.arrivals[path.replace(/\\/g, "/")]);
  if (!arrival) return null;
  const initial = (arrival.fromName.trim()[0] ?? "?").toUpperCase();
  return (
    <span
      className={cn("arrived-chip", arrival.fromUserId ? `remote-hue-${teammateHue(arrival.fromUserId)}` : "remote-hue-none", className)}
      title={`Arrived from ${arrival.fromName}'s machine`}
      data-testid="explorer-arrived-chip"
      role="img"
      aria-label={`arrived from ${arrival.fromName}`}
    >
      ↓ {initial}
    </span>
  );
}
