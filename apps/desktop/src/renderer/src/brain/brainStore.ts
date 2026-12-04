import { create } from 'zustand';
import type {
  BrainMemory,
  ContradictionReport,
  KnowledgeType,
  MemoryStatus,
  BrainSourceType
} from '@conflux/ipc';

interface BrainState {
  workspaceId: string | null;
  memories: BrainMemory[];
  contradictions: ContradictionReport[];
  activeFilter: KnowledgeType | 'all';
  statusFilter: MemoryStatus | 'all';
  searchQuery: string;
  isLoading: boolean;
  isAddModalOpen: boolean;
  isSupersedeModalOpen: boolean;
  targetForSupersede: BrainMemory | null;
  error: string | null;

  setWorkspace: (workspaceId: string | null) => void;
  fetchMemories: () => Promise<void>;
  fetchContradictions: () => Promise<void>;
  createMemory: (input: {
    knowledgeType: KnowledgeType;
    title: string;
    content: string;
    reason?: string;
    sourceType?: BrainSourceType;
    relatedFiles?: string[];
    tags?: string[];
  }) => Promise<void>;
  supersedeMemory: (
    oldMemoryId: string,
    input: {
      title: string;
      content: string;
      reason?: string;
      relatedFiles?: string[];
      tags?: string[];
    }
  ) => Promise<void>;
  deprecateMemory: (memoryId: string, reason?: string) => Promise<void>;
  setActiveFilter: (filter: KnowledgeType | 'all') => void;
  setStatusFilter: (filter: MemoryStatus | 'all') => void;
  setSearchQuery: (query: string) => void;
  openAddModal: () => void;
  closeAddModal: () => void;
  openSupersedeModal: (target: BrainMemory) => void;
  closeSupersedeModal: () => void;
}

export const useBrainStore = create<BrainState>((set, get) => ({
  workspaceId: null,
  memories: [],
  contradictions: [],
  activeFilter: 'all',
  statusFilter: 'active',
  searchQuery: '',
  isLoading: false,
  isAddModalOpen: false,
  isSupersedeModalOpen: false,
  targetForSupersede: null,
  error: null,

  setWorkspace: (workspaceId) => {
    set({ workspaceId, error: null });
    if (workspaceId) {
      void get().fetchMemories();
      void get().fetchContradictions();
    } else {
      set({ memories: [], contradictions: [] });
    }
  },

  fetchMemories: async () => {
    const { workspaceId, activeFilter, statusFilter, searchQuery } = get();
    if (!workspaceId) return;

    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.brain.list({
        workspaceId,
        ...(activeFilter !== 'all' ? { knowledgeType: activeFilter } : {}),
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
        ...(searchQuery ? { search: searchQuery } : {})
      });

      if (res.ok) {
        set({ memories: res.data.memories, isLoading: false });
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  fetchContradictions: async () => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    try {
      const res = await window.conflux.brain.checkContradictions({ workspaceId });
      if (res.ok) {
        set({ contradictions: res.data.contradictions });
      }
    } catch {
      // Non-blocking
    }
  },

  createMemory: async (input) => {
    const { workspaceId } = get();
    if (!workspaceId) return;

    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.brain.create({
        workspaceId,
        knowledgeType: input.knowledgeType,
        title: input.title,
        content: input.content,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.sourceType ? { sourceType: input.sourceType } : {}),
        ...(input.relatedFiles ? { relatedFiles: input.relatedFiles } : {}),
        ...(input.tags ? { tags: input.tags } : {})
      });

      if (res.ok) {
        set({ isAddModalOpen: false, isLoading: false });
        await get().fetchMemories();
        await get().fetchContradictions();
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  supersedeMemory: async (oldMemoryId, input) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.brain.supersede({
        oldMemoryId,
        title: input.title,
        content: input.content,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.relatedFiles ? { relatedFiles: input.relatedFiles } : {}),
        ...(input.tags ? { tags: input.tags } : {})
      });

      if (res.ok) {
        set({ isSupersedeModalOpen: false, targetForSupersede: null, isLoading: false });
        await get().fetchMemories();
        await get().fetchContradictions();
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  deprecateMemory: async (memoryId, reason) => {
    set({ isLoading: true, error: null });
    try {
      const res = await window.conflux.brain.deprecate({
        memoryId,
        ...(reason ? { reason } : {})
      });

      if (res.ok) {
        set({ isLoading: false });
        await get().fetchMemories();
        await get().fetchContradictions();
      } else {
        set({ error: res.error.message, isLoading: false });
      }
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err), isLoading: false });
    }
  },

  setActiveFilter: (filter) => {
    set({ activeFilter: filter });
    void get().fetchMemories();
  },

  setStatusFilter: (status) => {
    set({ statusFilter: status });
    void get().fetchMemories();
  },

  setSearchQuery: (searchQuery) => {
    set({ searchQuery });
    void get().fetchMemories();
  },

  openAddModal: () => set({ isAddModalOpen: true, error: null }),
  closeAddModal: () => set({ isAddModalOpen: false, error: null }),

  openSupersedeModal: (target) => set({ isSupersedeModalOpen: true, targetForSupersede: target, error: null }),
  closeSupersedeModal: () => set({ isSupersedeModalOpen: false, targetForSupersede: null, error: null })
}));
