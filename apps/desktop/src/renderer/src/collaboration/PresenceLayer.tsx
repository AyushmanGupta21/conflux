import * as React from "react";
import { cn } from "../lib/cn";
import { AgentMark, PersonAvatar } from "../components/ui/avatar";
import { teammateHue, useTeammateHueVersion } from "../shared/teammateColor";
import { Tooltip } from "../components/ui/tooltip";
import { StatusDot, toVisualStatus, STATUS_SPECS } from "../components/ui/status-indicator";
import { useAgentStore } from "../agent/agentStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useAccountStore } from "../account/accountStore";
import { PresenceStack, useLinkedProjectId } from "../shared/presence";

/**
 * Presence cluster (docs/collaboration.md §108, docs/ui-ux.md §59-§61).
 *
 * Shows the signed-in human (if any) plus every project agent with its live status. Agents are
 * geometric marks, humans are circles, so mixed teams read instantly. Teammates of the shared
 * project linked to this folder follow you, each in their own colour: click one to follow them.
 */
export const PresenceLayer: React.FC = () => {
  const agents = useAgentStore((s) => s.agents);
  const toggleAuxBar = useWorkbenchStore((s) => s.toggleAuxBar);
  const me = useAccountStore((s) => (s.state?.status === "signed_in" ? s.state.user : null));
  const linkedProjectId = useLinkedProjectId();
  useTeammateHueVersion();

  if (agents.length === 0 && !(me && linkedProjectId)) return null;

  const visible = agents.slice(0, 4);
  const overflow = agents.length - visible.length;

  return (
    <div data-testid="presence-layer" className="flex items-center gap-0.5" aria-label="Participants">
      {me ? (
        <>
          {/* Teammates here in join order, then you, as one overlapping stack in everyone's colour (as on
              the website: 20 px, overlapping by 6 px, a 2 px gap ring and a 1 px ring in their colour). */}
          <span className="flex items-center -space-x-1.5 [--avatar-ring-bg:var(--surface-raised)]">
            {linkedProjectId ? (
              <span className="flex items-center" data-testid="titlebar-teammates">
                <PresenceStack projectId={linkedProjectId} max={4} />
              </span>
            ) : null}
            <Tooltip content={`${me.display_name} (you)`} side="bottom">
              <span className="relative flex" data-testid="presence-self">
                <PersonAvatar name={me.display_name} src={me.avatar_url ?? undefined} hue={teammateHue(me.id)} size={20} ring />
              </span>
            </Tooltip>
          </span>
          <span className="mx-1.5 h-3.5 w-px bg-border" aria-hidden="true" />
        </>
      ) : null}
      {visible.map((agent, index) => {
        const visual = toVisualStatus(agent.status);
        return (
          <Tooltip key={agent.agentId} content={`${agent.name} — ${STATUS_SPECS[visual].label}`} side="bottom">
            <button
              type="button"
              onClick={toggleAuxBar}
              aria-label={`${agent.name}, ${STATUS_SPECS[visual].label}`}
              data-status={visual}
              className={cn("relative flex rounded-sm p-0.5 transition-ui hover:bg-surface-hover outline-none focus-visible:shadow-[var(--focus-ring)]")}
              data-index={index}
            >
              <AgentMark name={agent.name} role={agent.role} size="xs" />
              {/* Status stays visible at a glance, but only as color for activity; idle is a quiet gray dot. */}
              <StatusDot status={visual} className="absolute bottom-0 right-0 ring-[1.5px] ring-surface-base" label={STATUS_SPECS[visual].label} />
            </button>
          </Tooltip>
        );
      })}
      {overflow > 0 ? (
        <span className="px-0.5 text-[11px] tabular-nums text-fg-muted">+{overflow}</span>
      ) : null}
    </div>
  );
};
