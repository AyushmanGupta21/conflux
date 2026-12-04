import { useEffect, useMemo } from "react";
import type { CloudPresenceMember, TeamStatus } from "@conflux/ipc";
import { useAccountStore } from "../account/accountStore";
import { useSharedStore } from "../shared/sharedStore";
import { useLinkedProjectId } from "../shared/presence";
import { useTeamStore } from "./teamStore";
import { buildTeamModel, type TeamViewModel } from "./teamModel";

/** Coalesces bursts of coordination events (one agent start emits several) into one fetch. */
export const CHANGE_DEBOUNCE_MS = 400;
/** Fallback refresh while live: agents go offline lazily on the server (no event for it). */
export const LIVE_POLL_MS = 30_000;
/** Fallback refresh while the realtime connection is down or reconnecting. */
export const OFFLINE_POLL_MS = 15_000;

const NO_PRESENCE: CloudPresenceMember[] = [];

/**
 * Keeps the team store in step with the linked shared project. Mount once (Workbench), so the
 * Explorer badges and editor notice stay live even while the Team view is closed.
 *  - refresh when the project, sign-in or connection changes;
 *  - refresh (debounced) on `team:changed`;
 *  - a slow fallback poll, paused while the window is hidden.
 * Presence is not fetched here: it arrives on `cloud:presence` and is merged at render time.
 */
export function useTeamSync(): void {
  const linked = useLinkedProjectId();
  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  const realtime = useSharedStore((s) => s.realtimeStatus);
  const projectId = signedIn ? linked : null;

  useEffect(() => {
    const store = useTeamStore.getState();
    store.setProject(projectId);
    if (projectId) void store.refresh();
  }, [projectId]);

  // Back online: catch up at once instead of waiting for the next poll.
  useEffect(() => {
    if (projectId && realtime === "live") void useTeamStore.getState().refresh();
  }, [projectId, realtime]);

  useEffect(() => {
    if (!projectId) return undefined;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = window.conflux.events.onTeamChanged((payload) => {
      if (payload.projectId !== projectId) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void useTeamStore.getState().refresh();
      }, CHANGE_DEBOUNCE_MS);
    });
    return () => {
      if (timer) clearTimeout(timer);
      off();
    };
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return undefined;
    const every = realtime === "live" ? LIVE_POLL_MS : OFFLINE_POLL_MS;
    const id = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (useTeamStore.getState().refreshing) return;
      void useTeamStore.getState().refresh();
    }, every);
    return () => window.clearInterval(id);
  }, [projectId, realtime]);
}

// One model per (status, presence, user): the Team view, Explorer, tabs and editor notice share it.
let cached: { status: TeamStatus; presence: readonly CloudPresenceMember[]; me: string | null; local: readonly string[]; model: TeamViewModel } | null = null;

function modelFor(status: TeamStatus, presence: readonly CloudPresenceMember[], me: string | null, local: readonly string[]): TeamViewModel {
  if (cached && cached.status === status && cached.presence === presence && cached.me === me && cached.local === local) return cached.model;
  const model = buildTeamModel({ status, presence, me, localWorkItems: local });
  cached = { status, presence, me, local, model };
  return model;
}

/** The Team view model for the linked project, with live presence merged in (null until loaded). */
export function useTeamModel(): TeamViewModel | null {
  const status = useTeamStore((s) => s.status);
  const projectId = useTeamStore((s) => s.projectId);
  const presence = useSharedStore((s) => (projectId ? s.presence[projectId] : undefined)) ?? NO_PRESENCE;
  const me = useAccountStore((s) => s.state?.user?.id ?? null);
  const local = useTeamStore((s) => s.localWorkItems);
  return useMemo(() => (status ? modelFor(status, presence, me, local) : null), [status, presence, me, local]);
}
