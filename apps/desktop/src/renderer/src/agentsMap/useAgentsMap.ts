import { useMemo, useRef } from "react";
import { useAgentStore, type AgentRunView } from "../agent/agentStore";
import { useAccountStore } from "../account/accountStore";
import { useSharedStore } from "../shared/sharedStore";
import { useLinkedProjectId } from "../shared/presence";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { useTeamModel } from "../team/useTeam";
import { useTeamStore } from "../team/teamStore";
import { useSessionCards } from "../sessions/useSessionCards";
import { buildAgentsMap, sessionActivity, type AgentsMapGraph } from "./mapModel";

/** How the map's team part stands: local only (signed out / not linked), live, or offline. */
export type MapConnection = "signed_out" | "not_linked" | "live" | "connecting" | "offline";

export interface AgentsMapState {
  graph: AgentsMapGraph;
  /** The agent list is loading and nothing is known yet. */
  loading: boolean;
  /** The agent list could not be loaded (nothing to show). */
  error: string | null;
  /** A later agent action failed (the map is still shown). */
  agentError: string | null;
  /** The team picture is loading for the first time. */
  teamLoading: boolean;
  /** The team picture could not be refreshed (the last known one is still shown). */
  teamError: string | null;
  connection: MapConnection;
  projectName: string;
}

/** The agents map, live from the agent, model, account, shared and team stores (no new IPC). */
export function useAgentsMap(): AgentsMapState {
  const { cards, loading, error, agentError, teamLoading, teamError } = useSessionCards();
  const agents = useAgentStore((s) => s.agents);
  const selectedAgentId = useAgentStore((s) => s.selectedAgentId);
  const activeRun = useAgentStore((s) => s.activeRun);
  const activeTask = useAgentStore((s) => s.activeTask);
  const activeFilePath = useAgentStore((s) => s.activeFilePath);
  const timeline = useAgentStore((s) => s.timeline);
  const pendingApproval = useAgentStore((s) => s.pendingApproval);
  const chainPending = useAgentStore((s) => s.chainPending);
  const views = useAgentStore((s) => s.views);

  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  const accountOffline = useAccountStore((s) => s.state?.offline ?? false);
  const linkedId = useLinkedProjectId();
  const project = useSharedStore((s) => (linkedId ? s.projects.find((p) => p.project_id === linkedId) : undefined));
  const realtime = useSharedStore((s) => s.realtimeStatus);
  const workspaceName = useWorkspaceStore((s) => s.workspace?.workspaceName ?? "");
  const team = useTeamModel();
  const dependencies = useTeamStore((s) => s.status?.dependencies);

  const linked = signedIn && linkedId !== null;
  const connection: MapConnection = !signedIn
    ? "signed_out"
    : !linkedId
      ? "not_linked"
      : accountOffline
        ? "offline"
        : realtime === "live"
          ? "live"
          : realtime === "connecting"
            ? "connecting"
            : "offline";
  const projectName = (linked ? project?.name : null) || workspaceName || "This folder";

  const activity = useMemo(() => {
    const out: Record<string, string | null> = {};
    const selected: AgentRunView = { activeRun, activeTask, activeFilePath, timeline, pendingApproval, chainPending };
    for (const a of agents) out[a.agentId] = sessionActivity(a.agentId === selectedAgentId ? selected : views[a.agentId]);
    return out;
  }, [agents, selectedAgentId, activeRun, activeTask, activeFilePath, timeline, pendingApproval, chainPending, views]);

  const sessions = useMemo(() => cards.filter((c) => c.kind === "session"), [cards]);
  // Where each agent hung last time: an agent leaving a task stays beside it (no jump).
  const previousParents = useRef<ReadonlyMap<string, string>>(new Map());
  const graph = useMemo(() => {
    const built = buildAgentsMap({ projectName, linked, sessions, activity, team, dependencies: dependencies ?? [], previousParents: previousParents.current });
    previousParents.current = built.parents;
    return built;
  }, [projectName, linked, sessions, activity, team, dependencies]);

  return { graph, loading, error, agentError, teamLoading: linked && teamLoading, teamError: linked ? teamError : null, connection, projectName };
}
