import { create } from "zustand";
import type {
  CredentialKeyItem,
  SecretDetectionMatch,
  EnvironmentFilterResult,
  SecurityPrivacySettings,
  SecurityAuditReport,
} from "@conflux/ipc";

export interface SecurityStoreState {
  settings: SecurityPrivacySettings;
  credentials: CredentialKeyItem[];
  scanMatches: SecretDetectionMatch[];
  scanRedactedText: string;
  hasScanSecrets: boolean;
  envFilterResult: EnvironmentFilterResult | null;
  auditReport: SecurityAuditReport | null;
  isAuditing: boolean;
  isModalOpen: boolean;
  activeTab: "credentials" | "scanner" | "env-filter" | "privacy" | "audit";
  isLoading: boolean;
  error: string | null;
  successMessage: string | null;

  // Actions
  loadSettings: () => Promise<void>;
  updateSettings: (partial: Partial<SecurityPrivacySettings>) => Promise<void>;
  loadCredentials: () => Promise<void>;
  setCredential: (key: string, value: string) => Promise<boolean>;
  deleteCredential: (key: string) => Promise<boolean>;
  scanSecrets: (text: string) => Promise<void>;
  filterEnvironmentPreview: (env: Record<string, string | undefined>, strict?: boolean) => Promise<void>;
  runAuditSuite: () => Promise<void>;
  setModalOpen: (open: boolean) => void;
  setActiveTab: (tab: "credentials" | "scanner" | "env-filter" | "privacy" | "audit") => void;
  clearMessages: () => void;
}

export const useSecurityStore = create<SecurityStoreState>((set, get) => ({
  settings: {
    clipboardProtectionEnabled: true,
    notificationPrivacyEnabled: true,
    crashDumpRetentionDays: 7,
    envFilteringEnabled: true,
  },
  credentials: [],
  scanMatches: [],
  scanRedactedText: "",
  hasScanSecrets: false,
  envFilterResult: null,
  auditReport: null,
  isAuditing: false,
  isModalOpen: false,
  activeTab: "credentials",
  isLoading: false,
  error: null,
  successMessage: null,

  loadSettings: async () => {
    try {
      set({ isLoading: true, error: null });
      const res = await window.conflux.security.getPrivacySettings({});
      if (res.ok) {
        set({ settings: res.data.settings });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: (err as Error).message });
    } finally {
      set({ isLoading: false });
    }
  },

  updateSettings: async (partial: Partial<SecurityPrivacySettings>) => {
    try {
      set({ isLoading: true, error: null });
      const res = await window.conflux.security.updatePrivacySettings({ settings: partial });
      if (res.ok) {
        set({
          settings: res.data.settings,
          successMessage: "Security settings updated successfully.",
        });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: (err as Error).message });
    } finally {
      set({ isLoading: false });
    }
  },

  loadCredentials: async () => {
    try {
      set({ isLoading: true, error: null });
      const res = await window.conflux.security.listCredentialKeys({});
      if (res.ok) {
        set({ credentials: res.data.keys });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: (err as Error).message });
    } finally {
      set({ isLoading: false });
    }
  },

  setCredential: async (key: string, value: string) => {
    try {
      set({ isLoading: true, error: null, successMessage: null });
      const res = await window.conflux.security.setCredential({ key, value });
      if (res.ok) {
        await get().loadCredentials();
        set({ successMessage: `Credential "${key}" saved securely.` });
        return true;
      } else {
        set({ error: res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: (err as Error).message });
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  deleteCredential: async (key: string) => {
    try {
      set({ isLoading: true, error: null, successMessage: null });
      const res = await window.conflux.security.deleteCredential({ key });
      if (res.ok) {
        await get().loadCredentials();
        set({ successMessage: `Credential "${key}" deleted.` });
        return true;
      } else {
        set({ error: res.error.message });
        return false;
      }
    } catch (err) {
      set({ error: (err as Error).message });
      return false;
    } finally {
      set({ isLoading: false });
    }
  },

  scanSecrets: async (text: string) => {
    try {
      set({ isLoading: true, error: null });
      const res = await window.conflux.security.detectSecrets({ text });
      if (res.ok) {
        set({
          scanMatches: res.data.matches,
          scanRedactedText: res.data.redactedText,
          hasScanSecrets: res.data.hasSecrets,
        });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: (err as Error).message });
    } finally {
      set({ isLoading: false });
    }
  },

  filterEnvironmentPreview: async (env: Record<string, string | undefined>, strict?: boolean) => {
    try {
      set({ isLoading: true, error: null });
      const res = await window.conflux.security.filterEnvironment({ env, strict });
      if (res.ok) {
        set({ envFilterResult: res.data });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: (err as Error).message });
    } finally {
      set({ isLoading: false });
    }
  },

  runAuditSuite: async () => {
    try {
      set({ isAuditing: true, error: null });
      const res = await window.conflux.security.runAuditSuite({});
      if (res.ok) {
        set({ auditReport: res.data.report, successMessage: "Security audit suite completed successfully." });
      } else {
        set({ error: res.error.message });
      }
    } catch (err) {
      set({ error: (err as Error).message });
    } finally {
      set({ isAuditing: false });
    }
  },

  setModalOpen: (open: boolean) => set({ isModalOpen: open }),
  setActiveTab: (tab) => set({ activeTab: tab }),
  clearMessages: () => set({ error: null, successMessage: null }),
}));
