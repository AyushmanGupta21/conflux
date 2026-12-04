import { create } from "zustand";
import type { AgentModel, ModelCatalogEntry, ModelKeyProviderId, ModelProviderId, ModelProviderStatus, ModelSettings } from "@conflux/ipc";

/** The model list of one provider, as last fetched (live from the free presets). */
export interface ProviderModels {
  models: ModelCatalogEntry[];
  source: "live" | "builtin";
  message: string | null;
}

interface ModelState {
  settings: ModelSettings | null;
  providers: ModelProviderStatus[];
  catalog: ModelCatalogEntry[];
  /** Agents with their own provider and model (agent id -> choice); others use `settings`. */
  agentModels: Record<string, AgentModel>;
  /** The agent whose model is being saved. */
  savingAgent: string | null;
  /** Live model lists per provider (`model:listModels`). */
  providerModels: Partial<Record<ModelProviderId, ProviderModels>>;
  loadingModels: ModelProviderId | null;
  isLoading: boolean;
  isSaving: boolean;
  error: string | null;
  dialogOpen: boolean;

  load: () => Promise<void>;
  update: (patch: Partial<ModelSettings>) => Promise<boolean>;
  /** Defaults to the selected provider. */
  setApiKey: (apiKey: string, provider?: ModelKeyProviderId) => Promise<boolean>;
  clearApiKey: (provider?: ModelKeyProviderId) => Promise<boolean>;
  testConnection: () => Promise<{ ok: boolean; message: string; latencyMs: number } | null>;
  loadModels: (provider: ModelProviderId) => Promise<void>;
  /** Gives an agent its own model, or (`null`) back to the global setting. */
  setAgentModel: (agentId: string, choice: AgentModel | null) => Promise<boolean>;
  setDialogOpen: (open: boolean) => void;
}

const KEY_PROVIDERS: readonly ModelProviderId[] = ["anthropic", "groq", "openrouter", "nvidia"];

export function isKeyProvider(id: ModelProviderId | undefined): id is ModelKeyProviderId {
  return !!id && KEY_PROVIDERS.includes(id);
}

/** Renderer state for the model gateway settings (never holds an API key). */
export const useModelStore = create<ModelState>((set, get) => ({
  settings: null,
  providers: [],
  catalog: [],
  agentModels: {},
  savingAgent: null,
  providerModels: {},
  loadingModels: null,
  isLoading: false,
  isSaving: false,
  error: null,
  dialogOpen: false,

  load: async () => {
    set({ isLoading: true, error: null });
    const result = await window.conflux.model.getSettings();
    if (!result.ok) {
      set({ isLoading: false, error: result.error.message });
      return;
    }
    set({
      isLoading: false,
      settings: result.data.settings,
      providers: result.data.providers,
      catalog: result.data.catalog,
      agentModels: result.data.agentModels ?? {},
    });
  },

  setAgentModel: async (agentId, choice) => {
    set({ savingAgent: agentId, error: null });
    const result = await window.conflux.model.setAgentModel({ agentId, provider: choice?.provider ?? null, model: choice?.model ?? null });
    if (!result.ok) {
      set({ savingAgent: null, error: result.error.message });
      return false;
    }
    const next = { ...get().agentModels };
    if (result.data.choice) next[agentId] = result.data.choice;
    else delete next[agentId];
    set({ savingAgent: null, agentModels: next });
    return true;
  },

  update: async (patch) => {
    set({ isSaving: true, error: null });
    const result = await window.conflux.model.updateSettings(patch);
    if (!result.ok) {
      set({ isSaving: false, error: result.error.message });
      return false;
    }
    set({ isSaving: false, settings: result.data.settings });
    return true;
  },

  setApiKey: async (apiKey, provider) => {
    const target = provider ?? get().settings?.provider;
    if (!isKeyProvider(target)) return false;
    set({ isSaving: true, error: null });
    const result = await window.conflux.model.setApiKey({ provider: target, apiKey });
    if (!result.ok) {
      set({ isSaving: false, error: result.error.message });
      return false;
    }
    set({
      isSaving: false,
      providers: get().providers.map((p) => (p.id === result.data.provider.id ? result.data.provider : p)),
    });
    return true;
  },

  clearApiKey: async (provider) => {
    const target = provider ?? get().settings?.provider;
    if (!isKeyProvider(target)) return false;
    set({ isSaving: true, error: null });
    const result = await window.conflux.model.clearApiKey({ provider: target });
    if (!result.ok) {
      set({ isSaving: false, error: result.error.message });
      return false;
    }
    set({
      isSaving: false,
      providers: get().providers.map((p) => (p.id === result.data.provider.id ? result.data.provider : p)),
    });
    return true;
  },

  testConnection: async () => {
    const settings = get().settings;
    if (!settings) return null;
    const result = await window.conflux.model.testConnection({ provider: settings.provider, model: settings.model });
    if (!result.ok) {
      set({ error: result.error.message });
      return null;
    }
    return result.data;
  },

  loadModels: async (provider) => {
    set({ loadingModels: provider });
    const result = await window.conflux.model.listModels({ provider });
    if (!result.ok) {
      set({ loadingModels: null, error: result.error.message });
      return;
    }
    set({ loadingModels: null, providerModels: { ...get().providerModels, [provider]: result.data } });
  },

  setDialogOpen: (open) => set({ dialogOpen: open }),
}));
