import { create } from "zustand";
import type { TeamChatMessage } from "@conflux/ipc";
import { toast } from "../components/ui/toaster";
import { useAccountStore } from "../account/accountStore";
import { useSharedStore } from "../shared/sharedStore";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { mergeMessages, newestId, preview, unreadCount } from "./chatModel";

const CHAT_PAGE_SIZE_DEFAULT = 50;

/**
 * Team chat state (renderer). All I/O goes through `team:listChat` / `team:sendChat`; the
 * `team:chatChanged` event is only a wake signal (the newest page is fetched and merged).
 * Messages are teammate data: shown as plain text, never handed to an agent.
 */

export interface PendingChat {
  /** Local id (never sent). */
  localId: string;
  text: string;
  state: "sending" | "failed";
  error?: string;
}

export interface ProjectChat {
  messages: TeamChatMessage[];
  hasMore: boolean;
  loaded: boolean;
  loading: boolean;
  loadingOlder: boolean;
  error: string | null;
  pending: PendingChat[];
}

const EMPTY: ProjectChat = { messages: [], hasMore: false, loaded: false, loading: false, loadingOlder: false, error: null, pending: [] };
const READ_KEY = "conflux.chat.lastRead";

function loadLastRead(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(READ_KEY) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object") return {};
    return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string" && /^cht_[0-9A-Z]{26}$/.test(e[1])));
  } catch {
    return {};
  }
}

interface ChatStore {
  chats: Record<string, ProjectChat>;
  lastRead: Record<string, string>;
  /** The project the Chat view shows (null: the linked one, else the first). */
  selectedProjectId: string | null;
  /** True while the Chat view is on screen (messages there count as read). */
  viewing: boolean;

  init: () => () => void;
  select: (projectId: string | null) => void;
  setViewing: (viewing: boolean) => void;
  load: (projectId: string) => Promise<void>;
  loadOlder: (projectId: string) => Promise<void>;
  send: (projectId: string, text: string) => Promise<boolean>;
  retry: (projectId: string, localId: string) => Promise<void>;
  discard: (projectId: string, localId: string) => void;
  markRead: (projectId: string) => void;
}

let initialized = false;
let localSeq = 0;

export const useChatStore = create<ChatStore>((set, get) => {
  const patch = (projectId: string, change: Partial<ProjectChat> | ((c: ProjectChat) => Partial<ProjectChat>)): void =>
    set((s) => {
      const current = s.chats[projectId] ?? EMPTY;
      const next = typeof change === "function" ? change(current) : change;
      return { chats: { ...s.chats, [projectId]: { ...current, ...next } } };
    });

  const myUserId = (): string | null => useAccountStore.getState().state?.user?.id ?? null;

  /** Tells the person about teammates' new messages they are not looking at. */
  const notify = (projectId: string, before: readonly TeamChatMessage[], after: readonly TeamChatMessage[]): void => {
    const s = get();
    if (s.viewing && currentProjectId() === projectId) return;
    const seen = new Set(before.map((m) => m.messageId));
    const fresh = after.filter((m) => !seen.has(m.messageId) && m.author.userId !== myUserId());
    const last = fresh[fresh.length - 1];
    if (!last) return;
    const project = useSharedStore.getState().projects.find((p) => p.project_id === projectId)?.name;
    toast.info(`${last.author.name ?? "A teammate"}${project ? ` · ${project}` : ""}`, {
      description: preview(last.body),
      action: {
        label: "Reply",
        onClick: () => {
          get().select(projectId);
          useWorkbenchStore.getState().showSidebarView("chat");
        },
      },
    });
  };

  return {
    chats: {},
    lastRead: loadLastRead(),
    selectedProjectId: null,
    viewing: false,

    init: () => {
      if (initialized) return () => undefined;
      initialized = true;
      const offChat = window.conflux.events.onTeamChatChanged(({ projectId }) => void get().load(projectId));
      // Back online: messages may have been missed while the live channel was down.
      const offStatus = window.conflux.events.onCloudRealtimeStatus(({ status }) => {
        if (status !== "live") return;
        for (const [id, chat] of Object.entries(get().chats)) if (chat.loaded) void get().load(id);
      });
      // Every shared project's chat, so unread badges show without opening it first.
      const loadKnown = (): void => {
        for (const p of useSharedStore.getState().projects) if (!get().chats[p.project_id]?.loaded) void get().load(p.project_id);
      };
      loadKnown();
      const offProjects = useSharedStore.subscribe((s, prev) => {
        if (s.projects !== prev.projects) loadKnown();
        if (!s.signedIn && prev.signedIn) set({ chats: {}, selectedProjectId: null });
      });
      return () => {
        initialized = false;
        offChat();
        offStatus();
        offProjects();
      };
    },

    select: (projectId) => {
      set({ selectedProjectId: projectId });
      if (projectId) {
        // Live events for this project (the linked one is watched already).
        void window.conflux.cloud.getProject({ projectId, watch: true });
        if (!get().chats[projectId]?.loaded) void get().load(projectId);
      }
    },

    setViewing: (viewing) => set({ viewing }),

    load: async (projectId) => {
      if (get().chats[projectId]?.loading) return;
      patch(projectId, { loading: true });
      const r = await window.conflux.team.listChat({ projectId, limit: CHAT_PAGE_SIZE_DEFAULT });
      if (!r.ok) {
        patch(projectId, { loading: false, error: r.error.message });
        return;
      }
      const before = get().chats[projectId]?.messages ?? [];
      const wasLoaded = get().chats[projectId]?.loaded ?? false;
      patch(projectId, (c) => ({
        loading: false,
        loaded: true,
        error: null,
        messages: mergeMessages(c.messages, r.data.messages),
        // Only the first load knows whether older pages exist; later refreshes keep it.
        hasMore: c.loaded ? c.hasMore : r.data.hasMore,
      }));
      if (wasLoaded) notify(projectId, before, get().chats[projectId]!.messages);
      // The first time this device sees a project's chat, its history is not "unread".
      else if (get().lastRead[projectId] === undefined) get().markRead(projectId);
      if (get().viewing && currentProjectId() === projectId) get().markRead(projectId);
    },

    loadOlder: async (projectId) => {
      const chat = get().chats[projectId];
      const oldest = chat?.messages[0]?.messageId;
      if (!chat || !oldest || chat.loadingOlder || !chat.hasMore) return;
      patch(projectId, { loadingOlder: true });
      const r = await window.conflux.team.listChat({ projectId, before: oldest, limit: CHAT_PAGE_SIZE_DEFAULT });
      if (!r.ok) {
        patch(projectId, { loadingOlder: false, error: r.error.message });
        return;
      }
      patch(projectId, (c) => ({ loadingOlder: false, hasMore: r.data.hasMore, messages: mergeMessages(r.data.messages, c.messages) }));
    },

    send: async (projectId, text) => {
      const body = text.trim();
      if (!body) return false;
      const localId = `local-${++localSeq}`;
      patch(projectId, (c) => ({ pending: [...c.pending, { localId, text: body, state: "sending" }] }));
      return deliver(projectId, localId, body);
    },

    retry: async (projectId, localId) => {
      const item = get().chats[projectId]?.pending.find((p) => p.localId === localId);
      if (!item) return;
      patch(projectId, (c) => ({ pending: c.pending.map((p) => (p.localId === localId ? { localId, text: p.text, state: "sending" as const } : p)) }));
      await deliver(projectId, localId, item.text);
    },

    discard: (projectId, localId) => patch(projectId, (c) => ({ pending: c.pending.filter((p) => p.localId !== localId) })),

    markRead: (projectId) => {
      const newest = newestId(get().chats[projectId]?.messages ?? []);
      if (!newest || get().lastRead[projectId] === newest) return;
      const lastRead = { ...get().lastRead, [projectId]: newest };
      set({ lastRead });
      try {
        localStorage.setItem(READ_KEY, JSON.stringify(lastRead));
      } catch {
        // Storage full or blocked: unread counts reset next start, nothing else breaks.
      }
    },
  };

  async function deliver(projectId: string, localId: string, text: string): Promise<boolean> {
    const r = await window.conflux.team.sendChat({ projectId, text });
    if (!r.ok) {
      patch(projectId, (c) => ({ pending: c.pending.map((p) => (p.localId === localId ? { ...p, state: "failed" as const, error: r.error.message } : p)) }));
      return false;
    }
    patch(projectId, (c) => ({ pending: c.pending.filter((p) => p.localId !== localId), messages: mergeMessages(c.messages, [r.data.message]) }));
    get().markRead(projectId);
    return true;
  }

  /** The project the Chat view shows: the chosen one, else the folder's linked one, else the first. */
  function currentProjectId(): string | null {
    return resolveChatProject(get().selectedProjectId);
  }
});

/** The chosen project if it still exists, else the one linked to the open folder, else the first. */
export function resolveChatProject(selected: string | null, linkedWorkspaceId?: string | null): string | null {
  const projects = useSharedStore.getState().projects;
  if (selected && projects.some((p) => p.project_id === selected)) return selected;
  const linked = linkedWorkspaceId ? projects.find((p) => p.linkedWorkspaceId === linkedWorkspaceId) : projects.find((p) => p.linkedWorkspaceId);
  return linked?.project_id ?? projects[0]?.project_id ?? null;
}

/** Unread teammates' messages across every shared project (the activity bar badge). */
export function useTotalUnread(): number {
  return useChatStore((s) => {
    const me = useAccountStore.getState().state?.user?.id ?? null;
    let total = 0;
    for (const [id, chat] of Object.entries(s.chats)) total += unreadCount(chat.messages, s.lastRead[id] ?? null, me);
    return total;
  });
}
