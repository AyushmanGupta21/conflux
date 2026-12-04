import { useMemo } from "react";
import { useAgentStore } from "../agent/agentStore";
import { useModelStore } from "../agent/modelStore";
import { effectiveChoice, modelName } from "../agent/agentModelChoice";
import { useAccountStore } from "../account/accountStore";
import { useTeamModel } from "../team/useTeam";
import { useTeamStore } from "../team/teamStore";
import { buildOwnSessionCards, buildTeamCards, type SessionCard } from "./sessionsModel";

export interface SessionCardsState {
  cards: SessionCard[];
  /** The agent list is loading and nothing is known yet. */
  loading: boolean;
  /** The agent list could not be loaded (nothing to show). */
  error: string | null;
  /** A later agent action failed (cards still shown). */
  agentError: string | null;
  /** The team picture is loading for the first time (linked project, signed in). */
  teamLoading: boolean;
  /** The team picture could not be refreshed (the last known one is still shown). */
  teamError: string | null;
}

/** Every card of the Sessions home, live from the agent, model, account and team stores. */
export function useSessionCards(): SessionCardsState {
  const agents = useAgentStore((s) => s.agents);
  const selectedAgentId = useAgentStore((s) => s.selectedAgentId);
  const activeRun = useAgentStore((s) => s.activeRun);
  const activeTask = useAgentStore((s) => s.activeTask);
  const activeFilePath = useAgentStore((s) => s.activeFilePath);
  const timeline = useAgentStore((s) => s.timeline);
  const pendingApproval = useAgentStore((s) => s.pendingApproval);
  const chainPending = useAgentStore((s) => s.chainPending);
  const views = useAgentStore((s) => s.views);
  const history = useAgentStore((s) => s.history);
  const isLoading = useAgentStore((s) => s.isLoading);
  const error = useAgentStore((s) => s.error);

  const settings = useModelStore((s) => s.settings);
  const catalog = useModelStore((s) => s.catalog);
  const agentModels = useModelStore((s) => s.agentModels);

  const user = useAccountStore((s) => (s.state?.status === "signed_in" ? s.state.user : null));
  const teamModel = useTeamModel();
  const teamStatus = useTeamStore((s) => s.status);
  const teamLoading = useTeamStore((s) => s.loading);
  const teamError = useTeamStore((s) => s.error);

  const modelLabels = useMemo(() => {
    const labels: Record<string, string> = {};
    if (!settings) return labels;
    for (const a of agents) {
      const choice = effectiveChoice(agentModels[a.agentId] ?? null, settings);
      if (choice) labels[a.agentId] = modelName(choice, catalog);
    }
    return labels;
  }, [agents, agentModels, settings, catalog]);

  const own = useMemo(
    () =>
      buildOwnSessionCards({
        agents,
        selectedAgentId,
        selectedView: { activeRun, activeTask, activeFilePath, timeline, pendingApproval, chainPending },
        views,
        history,
        modelLabels,
        me: { id: user?.id ?? null, name: user?.display_name?.trim() || "You" },
      }),
    [agents, selectedAgentId, activeRun, activeTask, activeFilePath, timeline, pendingApproval, chainPending, views, history, modelLabels, user],
  );

  const heartbeats = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of teamStatus?.agents ?? []) {
      const at = Date.parse(a.last_heartbeat_at);
      if (Number.isFinite(at)) map.set(a.agent_id, at);
    }
    return map;
  }, [teamStatus]);

  const team = useMemo(() => buildTeamCards({ model: teamModel, heartbeats }), [teamModel, heartbeats]);
  const cards = useMemo(() => [...own, ...team], [own, team]);

  return {
    cards,
    loading: isLoading && agents.length === 0 && !error,
    error: agents.length === 0 ? error : null,
    agentError: agents.length > 0 ? error : null,
    teamLoading: teamLoading && !teamModel,
    teamError,
  };
}
