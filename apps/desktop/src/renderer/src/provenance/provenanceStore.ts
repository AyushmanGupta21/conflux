import { create } from 'zustand';
import type {
  ChangeProvenance,
  ProvenanceActorType,
  ProvenanceTargetType,
} from '@conflux/ipc';

export interface ProvenanceStats {
  totalEvents: number;
  userEvents: number;
  agentEvents: number;
  fileChanges: number;
  toolExecutions: number;
  verificationEvents: number;
  gitEvents: number;
}

interface ProvenanceState {
  workspaceId: string | null;
  items: ChangeProvenance[];
  total: number;
  stats: ProvenanceStats | null;
  targetTypeFilter: ProvenanceTargetType | 'all';
  actorTypeFilter: ProvenanceActorType | 'all';
  searchQuery: string;
  selectedProvenance: ChangeProvenance | null;
  isLoading: boolean;
  error: string | null;

  setWorkspace: (workspaceId: string | null) => void;
  fetchProvenance: () => Promise<void>;
  fetchStats: () => Promise<void>;
  setTargetTypeFilter: (filter: ProvenanceTargetType | 'all') => void;
  setActorTypeFilter: (filter: ProvenanceActorType | 'all') => void;
  setSearchQuery: (query: string) => void;
  setSelectedProvenance: (item: ChangeProvenance | null) => void;
}

export const useProvenanceStore = create<ProvenanceState>((set, get) => ({
  workspaceId: null,
  items: [],
  total: 0,
  stats: null,
  targetTypeFilter: 'all',
  actorTypeFilter: 'all',
  searchQuery: '',
  selectedProvenance: null,
  isLoading: false,
  error: null,

  setWorkspace: (workspaceId) => {
    set({ workspaceId, items: [], total: 0, stats: null });
    if (workspaceId) {
      void get().fetchProvenance();
      void get().fetchStats();
    }
  },

  fetchProvenance: async () => {
    const { workspaceId, targetTypeFilter, actorTypeFilter } = get();
    if (!workspaceId) return;

    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.provenance.query({
        workspaceId,
        ...(targetTypeFilter !== 'all' ? { targetType: targetTypeFilter } : {}),
        ...(actorTypeFilter !== 'all' ? { actorType: actorTypeFilter } : {}),
        limit: 100,
      });

      if (res.ok) {
        set({ items: res.data.items, total: res.data.total, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: String(err), isLoading: false });
    }
  },

  fetchStats: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    try {
      const res = await window.conflux.provenance.getStats({ workspaceId });
      if (res.ok) {
        set({ stats: res.data });
      }
    } catch {
      // Best-effort stats
    }
  },

  setTargetTypeFilter: (filter) => {
    set({ targetTypeFilter: filter });
    void get().fetchProvenance();
  },

  setActorTypeFilter: (filter) => {
    set({ actorTypeFilter: filter });
    void get().fetchProvenance();
  },

  setSearchQuery: (query) => {
    set({ searchQuery: query });
  },

  setSelectedProvenance: (item) => {
    set({ selectedProvenance: item });
  },
}));
