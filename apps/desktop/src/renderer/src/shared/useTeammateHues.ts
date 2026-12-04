import { useEffect, useRef } from "react";
import { useAccountStore } from "../account/accountStore";
import { EMPTY_MEMBERS, useMembersStore } from "../people/membersStore";
import { useSharedStore } from "./sharedStore";
import { useLinkedProjectId } from "./presence";
import { hasJoinOrderHue, setTeammateHueMembers } from "./teammateColor";

/** A teammate we have no colour for yet is looked up again at most this often. */
export const MEMBERS_RELOAD_MS = 30_000;

/**
 * Keeps the teammate colours in join order (G11) for the shared project linked to this window:
 * reads its members (`cloud:listMembers`, through the shared members store) and hands them to
 * `teammateHue`. A person who shows up in presence before the list knows them makes it read the
 * list again (throttled). Mount once (Workbench).
 */
export function useTeammateHues(): void {
  const linked = useLinkedProjectId();
  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  const projectId = signedIn ? linked : null;
  const entry = useMembersStore((s) => (projectId ? s.byProject[projectId] : undefined)) ?? EMPTY_MEMBERS;
  const presence = useSharedStore((s) => (projectId ? s.presence[projectId] : undefined));
  const lastReload = useRef(0);

  useEffect(() => {
    if (!projectId) return;
    const current = useMembersStore.getState().byProject[projectId];
    if (!current || (current.members === null && !current.loading)) void useMembersStore.getState().load(projectId);
  }, [projectId]);

  useEffect(() => {
    setTeammateHueMembers(projectId ? entry.members : null);
  }, [projectId, entry.members]);

  useEffect(() => {
    if (!projectId || !presence || entry.members === null || entry.loading) return;
    if (!presence.some((m) => !hasJoinOrderHue(m.user_id))) return;
    const now = Date.now();
    if (now - lastReload.current < MEMBERS_RELOAD_MS) return;
    lastReload.current = now;
    void useMembersStore.getState().load(projectId);
  }, [projectId, presence, entry.members, entry.loading]);
}
