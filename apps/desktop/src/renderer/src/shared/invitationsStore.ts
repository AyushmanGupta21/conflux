import { create } from "zustand";
import type { CloudInvitation } from "@conflux/ipc";
import { toast } from "../components/ui/toaster";
import { useSharedStore } from "./sharedStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";

/**
 * Your pending invitations to shared projects (`cloud:listInvitations`). Joining a project
 * always takes your own Accept: nobody can add you by typing your email. Checked when the app
 * starts, every {@link POLL_MS}, and when the live channel comes back; a new invitation shows a
 * notification with Accept.
 */
export const POLL_MS = 30_000;

interface InvitationsStore {
  invitations: CloudInvitation[];
  loaded: boolean;
  error: string | null;
  /** Invitations being answered (buttons disabled meanwhile). */
  busy: Record<string, "accept" | "decline">;
  init: () => () => void;
  refresh: () => Promise<void>;
  respond: (invitationId: string, accept: boolean) => Promise<boolean>;
}

let initialized = false;
/** Invitations already announced in this run (each one notifies once). */
const announced = new Set<string>();

export const useInvitationsStore = create<InvitationsStore>((set, get) => ({
  invitations: [],
  loaded: false,
  error: null,
  busy: {},

  init: () => {
    if (initialized) return () => undefined;
    initialized = true;
    const tick = (): void => {
      if (useSharedStore.getState().signedIn) void get().refresh();
    };
    tick();
    const timer = window.setInterval(tick, POLL_MS);
    const offStatus = window.conflux.events.onCloudRealtimeStatus(({ status }) => {
      if (status === "live") tick();
    });
    const offShared = useSharedStore.subscribe((s, prev) => {
      if (s.signedIn && !prev.signedIn) tick();
      if (!s.signedIn && prev.signedIn) set({ invitations: [], loaded: false, error: null });
    });
    window.addEventListener("focus", tick);
    return () => {
      initialized = false;
      window.clearInterval(timer);
      offStatus();
      offShared();
      window.removeEventListener("focus", tick);
    };
  },

  refresh: async () => {
    const r = await window.conflux.cloud.listInvitations();
    if (!r.ok) {
      set({ error: r.error.message, loaded: true });
      return;
    }
    set({ invitations: r.data.invitations, loaded: true, error: null });
    for (const inv of r.data.invitations) {
      if (announced.has(inv.invitationId)) continue;
      announced.add(inv.invitationId);
      toast.info(`${inv.invitedByName} invited you to ${inv.projectName}`, {
        description: `You would join as ${inv.role}. Nothing changes until you accept.`,
        duration: 15_000,
        action: { label: "Accept", onClick: () => void get().respond(inv.invitationId, true) },
      });
    }
  },

  respond: async (invitationId, accept) => {
    const inv = get().invitations.find((i) => i.invitationId === invitationId);
    if (get().busy[invitationId]) return false;
    set((s) => ({ busy: { ...s.busy, [invitationId]: accept ? "accept" : "decline" } }));
    const r = await window.conflux.cloud.respondInvitation({ invitationId, accept });
    set((s) => {
      const { [invitationId]: _, ...busy } = s.busy;
      return { busy };
    });
    if (!r.ok) {
      toast.error(accept ? "Could not join the project" : "Could not decline the invitation", { description: r.error.message });
      // It may have been cancelled or expired meanwhile: show the current list.
      void get().refresh();
      return false;
    }
    set((s) => ({ invitations: s.invitations.filter((i) => i.invitationId !== invitationId) }));
    if (accept) {
      await useSharedStore.getState().loadProjects(true);
      const projectId = r.data.projectId;
      toast.success(`You joined ${inv?.projectName ?? "the project"}`, {
        description: "Open it to link a folder, see its tasks and chat with the team.",
        action: projectId
          ? {
              label: "Open",
              onClick: () => {
                useWorkbenchStore.getState().showSidebarView("shared");
                void useSharedStore.getState().select(projectId);
              },
            }
          : undefined,
      });
    } else {
      toast.info(`Declined the invitation to ${inv?.projectName ?? "the project"}`);
    }
    return true;
  },
}));
