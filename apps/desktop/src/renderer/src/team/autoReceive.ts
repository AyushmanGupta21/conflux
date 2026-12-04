import { useEffect } from "react";
import { create } from "zustand";
import type { IpcResponse, TeamChangeset, TeamStatus } from "@conflux/ipc";

type TeamAutoReceiveMode = IpcResponse<"team:getAutoReceive">["mode"];
import { toast } from "../components/ui/toaster";
import { useAccountStore } from "../account/accountStore";
import { useWorkspaceStore } from "../workbench/workspaceStore";
import { useTeamStore } from "./teamStore";
import { describeChangeset, cap, LIMITS } from "./teamModel";
import { firstName } from "./planModel";
import { changesetAuthor, noteArrivals, noteConflicts, showTeamToast } from "./teamToasts";
import { missedChangesets, noticeMissed } from "./catchUp";
import { settleBuffersBeforeApply } from "../editor/unsavedPaths";

/**
 * Automatic receive (docs/plans/website-parity.md, G4; owner decision "ask once, then
 * remember"). When a teammate's finished changeset arrives for the linked project:
 *  - not decided yet: ask "Receive Priya's finished changes automatically?" once, and remember
 *    the answer for the project (`team:setAutoReceive`, reversible in Account settings);
 *  - on: apply it at once with `auto: true`; the core refuses unless it is on, never applies
 *    files that can run code (they wait for you), keeps conflicts aside, honours the policy,
 *    live claims and unsaved buffers, and audits it;
 *  - off: "N files ready from X's machine" with [Apply] [View].
 * Only changesets that appear while the window watches the project count as arriving here.
 * What was already there when the project loaded (work finished while this device was away)
 * is caught up on instead: applied oldest first when automatic receive is on, otherwise
 * offered once in one notice (`catchUp.ts`).
 */
interface AutoReceiveState {
  projectId: string | null;
  mode: TeamAutoReceiveMode | null;
  error: string | null;
  load: (projectId: string | null) => Promise<void>;
  setMode: (mode: TeamAutoReceiveMode) => Promise<{ ok: true } | { ok: false; error: string }>;
}

export const useAutoReceive = create<AutoReceiveState>((set, get) => ({
  projectId: null,
  mode: null,
  error: null,
  load: async (projectId) => {
    set({ projectId, mode: null, error: null });
    if (!projectId) return;
    const r = await window.conflux.team.getAutoReceive({ projectId });
    if (get().projectId !== projectId) return;
    set(r.ok ? { mode: r.data.mode } : { error: r.error.message });
  },
  setMode: async (mode) => {
    const projectId = get().projectId;
    if (!projectId) return { ok: false, error: "This folder is not linked to a shared project." };
    const r = await window.conflux.team.setAutoReceive({ projectId, mode });
    if (!r.ok) return { ok: false, error: r.error.message };
    if (get().projectId === projectId) set({ mode: r.data.mode, error: null });
    return { ok: true };
  },
}));

/** Changesets that arrived between two snapshots: new ids, finished, from someone else, not applied here. */
export function arrivedChangesets(prev: ReadonlySet<string>, status: Pick<TeamStatus, "changesets">, me: string | null): TeamChangeset[] {
  return (status.changesets ?? []).filter(
    (c) => !prev.has(c.changeset_id) && c.kind === "complete" && !c.expired && c.file_count > 0 && c.local === null && !!c.agent && c.agent.owner_user_id !== me,
  );
}

const ownerFirst = (c: TeamChangeset): string => firstName(cap(c.agent?.owner_name, LIMITS.name)) || "a teammate";
const possessive = (name: string): string => (name === "a teammate" ? "a teammate's" : /s$/i.test(name) ? `${name}'` : `${name}'s`);

/** Applies one arrived changeset automatically (the core checks that it is on). */
async function receive(c: TeamChangeset): Promise<void> {
  const projectId = useTeamStore.getState().projectId;
  const workspaceId = useWorkspaceStore.getState().workspace?.workspaceId;
  if (!projectId || !workspaceId) return;
  await settleBuffersBeforeApply();
  const r = await window.conflux.team.applyChanges({ projectId, workspaceId, changesetId: c.changeset_id, auto: true });
  void useTeamStore.getState().refresh();
  if (!r.ok) {
    toast.error(`Could not receive ${possessive(ownerFirst(c))} changes`, { description: r.error.message });
    return;
  }
  const author = changesetAuthor(c.changeset_id);
  const from = { ...author, fromName: ownerFirst(c), fromUserId: c.agent?.owner_user_id ?? null };
  if (r.data.files.some((f) => f.outcome === "conflict")) {
    noteArrivals(r.data.files, from, null);
    noteConflicts(c.changeset_id, r.data.files, from.fromName);
  } else {
    noteArrivals(r.data.files, from, `arrived:${c.changeset_id}`);
  }
  if (r.data.needsConfirmation.length > 0) {
    const n = r.data.needsConfirmation.length;
    showTeamToast({
      key: `confirm:${c.changeset_id}`,
      tone: "info",
      title: `${n} file${n === 1 ? "" : "s"} from ${possessive(from.fromName)} machine can run code`,
      body: "Files that can run code are never applied automatically. Review them and apply if you trust them.",
      actions: [{ label: "Review", testId: "team-toast-review", onClick: () => view(c) }],
    });
  }
}

function view(c: TeamChangeset): void {
  const me = useAccountStore.getState().state?.user?.id ?? null;
  void import("./changesDialogHost").then((m) => m.useChangesDialogHost.getState().open({ changeset: describeChangeset(c, me), title: `${possessive(ownerFirst(c))} changes` }));
}

/** "N files ready from X's machine" [Apply] [View] (automatic receive off or not decided). */
function offerApply(c: TeamChangeset): void {
  showTeamToast({
    key: `ready:${c.changeset_id}`,
    tone: "info",
    title: `${c.file_count} file${c.file_count === 1 ? "" : "s"} ready from ${possessive(ownerFirst(c))} machine`,
    body: "Finished work from your team. Applying merges it three ways and never overwrites your edits.",
    actions: [
      {
        label: "Apply",
        testId: "team-toast-apply",
        onClick: () =>
          void useTeamStore
            .getState()
            .applyChanges(c.changeset_id, false)
            .then((r) => {
              if (!r.ok) toast.error("Could not apply the changes", { description: r.error });
              else if (r.data.files.some((f) => f.outcome === "conflict")) noteConflicts(c.changeset_id, r.data.files, ownerFirst(c));
              else noteArrivals(r.data.files, { fromUserId: c.agent?.owner_user_id ?? null, fromName: ownerFirst(c), changesetId: c.changeset_id }, `arrived:${c.changeset_id}`);
              if (r.ok && r.data.needsConfirmation.length > 0) view(c);
            }),
      },
      { label: "View", testId: "team-toast-view", onClick: () => view(c) },
    ],
  });
}

/** The one-time question for the project. */
function ask(c: TeamChangeset): void {
  const name = ownerFirst(c);
  // Asked once per window and project; until it is answered, later arrivals offer Apply.
  const asked = showTeamToast({
    key: `ask-auto:${useTeamStore.getState().projectId}`,
    tone: "agent",
    title: `Receive ${possessive(name)} finished changes automatically?`,
    body: `${c.file_count} file${c.file_count === 1 ? "" : "s"} just arrived. Automatic receive merges three ways, keeps conflicts aside and never applies files that can run code. You can change this in Account settings.`,
    duration: 60_000,
    actions: [
      {
        label: "Receive automatically",
        testId: "team-autoreceive-allow",
        onClick: () =>
          void useAutoReceive
            .getState()
            .setMode("on")
            .then((r) => {
              if (r.ok) void receive(c);
              else toast.error("Could not save the setting", { description: r.error });
            }),
      },
      {
        label: "Ask me each time",
        testId: "team-autoreceive-ask",
        onClick: () =>
          void useAutoReceive
            .getState()
            .setMode("off")
            .then((r) => {
              if (r.ok) offerApply(c);
              else toast.error("Could not save the setting", { description: r.error });
            }),
      },
    ],
  });
  if (!asked) offerApply(c);
}

/** Calls `fn` with the project's automatic receive setting once it has loaded (null if it could not be read). */
function whenModeKnown(projectId: string, fn: (mode: TeamAutoReceiveMode | null) => void): void {
  const known = (s: AutoReceiveState): boolean => s.projectId === projectId && (s.mode !== null || s.error !== null);
  if (known(useAutoReceive.getState())) {
    fn(useAutoReceive.getState().mode);
    return;
  }
  const stop = useAutoReceive.subscribe((s) => {
    if (s.projectId !== projectId && s.projectId !== null) {
      stop();
      return;
    }
    if (known(s)) {
      stop();
      fn(s.mode);
    }
  });
}

/** Mount once while a workspace is open. */
export function useAutoReceiveWatcher(): void {
  const projectId = useTeamStore((s) => s.projectId);
  useEffect(() => {
    void useAutoReceive.getState().load(projectId);
  }, [projectId]);

  useEffect(() => {
    let seen: Set<string> | null = null;
    let seenFor: string | null = null;
    let offline = false;
    const check = (status: TeamStatus | null, project: string | null): void => {
      if (!status || !project || status.project_id !== project) return;
      if (seenFor !== project || seen === null || offline) {
        // First snapshot of the project (or the first after being offline): what is there
        // already did not just arrive; what this checkout never applied is caught up on.
        seen = new Set((status.changesets ?? []).map((c) => c.changeset_id));
        seenFor = project;
        offline = false;
        const me = useAccountStore.getState().state?.user?.id ?? null;
        const missed = missedChangesets(status, me);
        if (missed.length > 0) whenModeKnown(project, (mode) => noticeMissed(project, missed, mode));
        return;
      }
      const me = useAccountStore.getState().state?.user?.id ?? null;
      const arrived = arrivedChangesets(seen, status, me);
      for (const c of status.changesets ?? []) seen.add(c.changeset_id);
      const mode = useAutoReceive.getState().mode;
      for (const c of arrived) {
        if (mode === "on") void receive(c);
        else if (mode === "ask") ask(c);
        else offerApply(c);
      }
    };
    const initial = useTeamStore.getState();
    check(initial.status, initial.projectId);
    return useTeamStore.subscribe((s, prev) => {
      // The server could not be reached: the next snapshot that loads is a return.
      if (s.error && !prev.error && s.projectId === prev.projectId && seen !== null) offline = true;
      if (s.status !== prev.status || s.projectId !== prev.projectId || (offline && !s.error && prev.error)) check(s.status, s.projectId);
    });
  }, []);
}
