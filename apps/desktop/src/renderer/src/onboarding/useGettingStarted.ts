import { useEffect, useMemo } from "react";
import { useAccountStore } from "../account/accountStore";
import { useAgentStore } from "../agent/agentStore";
import { useModelStore } from "../agent/modelStore";
import { useSharedStore } from "../shared/sharedStore";
import { useLinkedProjectId } from "../shared/presence";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { EMPTY_MEMBERS, useMembersStore } from "../people/membersStore";
import { buildChecklist, type Checklist } from "./gettingStartedModel";

/**
 * The Getting started checklist, live from the account, workspace, shared-project, model,
 * agent and members stores. Mounted with the activity bar, so it also reads what it needs
 * once (model settings, the linked project's members) when nothing else has yet.
 */
export function useGettingStarted(): Checklist {
  const auth = useAccountStore((s) => s.state?.status ?? null);
  const userName = useAccountStore((s) => (s.state?.status === "signed_in" ? (s.state.user?.display_name ?? null) : null));
  const workspace = useWorkspaceStore((s) => s.workspace);
  const linkedProjectId = useLinkedProjectId();
  const projects = useSharedStore((s) => s.projects);
  const projectsLoading = useSharedStore((s) => s.loading && s.projects.length === 0);

  const settings = useModelStore((s) => s.settings);
  const providers = useModelStore((s) => s.providers);
  const modelLoading = useModelStore((s) => s.isLoading);
  const modelError = useModelStore((s) => s.error);

  const agentWorkspaceId = useAgentStore((s) => s.workspaceId);
  const agentsLoading = useAgentStore((s) => s.isLoading);
  const historyCount = useAgentStore((s) => s.history.length);
  // A run on now counts too (its history row may not be read back yet).
  const runningNow = useAgentStore((s) => [s, ...Object.values(s.views)].some((v) => v.activeRun !== null));

  const signedIn = auth === "signed_in";
  const membersEntry = useMembersStore((s) => (linkedProjectId ? s.byProject[linkedProjectId] : undefined)) ?? EMPTY_MEMBERS;

  // Model settings are read lazily elsewhere (the model picker); the checklist needs them now.
  useEffect(() => {
    const s = useModelStore.getState();
    if (!s.settings && !s.isLoading && !s.error) void s.load();
  }, []);

  // The linked project's members, once per project (the People page refreshes them).
  useEffect(() => {
    if (!signedIn || !linkedProjectId) return;
    const entry = useMembersStore.getState().byProject[linkedProjectId];
    if (!entry || (entry.members === null && !entry.loading && !entry.error)) void useMembersStore.getState().load(linkedProjectId);
  }, [signedIn, linkedProjectId]);

  return useMemo(() => {
    const linked = linkedProjectId ? (projects.find((p) => p.project_id === linkedProjectId) ?? null) : null;
    const keyProviders = providers.filter((p) => p.requiresApiKey && p.configured).map((p) => p.displayName);
    return buildChecklist({
      auth,
      userName,
      folderName: workspace?.workspaceName ?? null,
      linkedProject: signedIn && linked ? { name: linked.name } : null,
      projectsLoading,
      model: { loading: !settings && (modelLoading || !modelError), error: settings ? null : modelError, keyProviders, localModel: settings?.provider === "ollama" },
      sessions: {
        loading: !!workspace && (agentWorkspaceId !== workspace.workspaceId || (agentsLoading && historyCount === 0)),
        runs: workspace && agentWorkspaceId === workspace.workspaceId ? Math.max(historyCount, runningNow ? 1 : 0) : 0,
      },
      invite: { members: membersEntry.members?.length ?? null, loading: membersEntry.loading || (membersEntry.members === null && !membersEntry.error) },
    });
  }, [auth, userName, workspace, linkedProjectId, projects, projectsLoading, settings, providers, modelLoading, modelError, agentWorkspaceId, agentsLoading, historyCount, runningNow, signedIn, membersEntry]);
}
