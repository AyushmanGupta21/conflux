import { useInvitationsStore } from "../shared/invitationsStore";
import { useChatStore } from "../chat/chatStore";
import * as React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { TooltipProvider } from "../components/ui/tooltip";
import { Toaster, toast } from "../components/ui/toaster";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "../components/ui/resizable";
import { useWorkbenchStore, initThemeListener } from "./workbenchStore";
import { useWorkspaceStore } from "./workspaceStore";
import { TitleBar } from "./TitleBar";
import { ActivityBar } from "./ActivityBar";
import { SideBar } from "./SideBar";
import { EditorArea } from "./EditorArea";
import { PanelArea } from "./PanelArea";
import { StatusBar } from "./StatusBar";
import { WelcomeView } from "./WelcomeView";
import { usePanelRef } from "react-resizable-panels";
import { AuxBar, AUX_AGENT_MIN, AUX_TEAM_MIN, auxWidthFor, useAuxPanelSizing, useAuxView } from "./AuxBar";
import { useTeammateHues } from "../shared/useTeammateHues";
import { PreviewPane } from "../preview/PreviewPane";
import { usePreviewStore } from "../preview/previewStore";
import { QuickOpenModal } from "../search/QuickOpenModal";
import { ToolchainModal } from "../toolchain/ToolchainModal";
import { PermissionsManagerModal } from "../policy/PermissionsManagerModal";
import { ResourceManagementModal } from "../resource/ResourceManagementModal";
import { AgentRecoveryModal } from "../agent/AgentRecoveryModal";
import { OfflineRecoveryModal } from "../offline/OfflineRecoveryModal";
import { SecurityGovernanceModal } from "../security/SecurityGovernanceModal";
import { MemoryManagementModal } from "../resource/MemoryManagementModal";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { ModelSettingsDialog } from "../agent/ModelSettingsDialog";
import { UpdateDialog, useUpdateNotifications } from "../update/UpdateDialog";
import { AccountDialog, SessionExpiredBanner } from "../account/AccountDialog";
import { CloneRepositoryDialog } from "../git/CloneRepositoryDialog";
import { PeoplePage } from "../people/PeoplePage";
import { GettingStartedDialog } from "../onboarding/GettingStartedDialog";
import { useAccountStore } from "../account/accountStore";
import { useSharedStore } from "../shared/sharedStore";
import { usePresenceReporter } from "../shared/presence";
import { useTeamSync } from "../team/useTeam";
import { useEditorStore } from "../editor/editorStore";
import { useTerminalStore } from "../terminal/terminalStore";
import { useGitStore } from "../git/gitStore";
import { useAgentStore } from "../agent/agentStore";
import { useVerificationStore } from "../verification/verificationStore";
import { useBrainStore } from "../brain/brainStore";
import { useResourceStore } from "../resource/resourceStore";
import { useRecoveryStore } from "../agent/recoveryStore";
import { useSecurityStore } from "../security/securityStore";
import { useMotionStore } from "../motion/useMotionStore";
import { shortcutRegistry, initializeGlobalShortcuts } from "../shortcuts/shortcutRegistry";
import type { CommandContext } from "../palette/commandRegistry";

type QuickOpenMode = "files" | "commands" | "symbols";

/**
 * The CONFLUX workbench (TASK-DESIGN-002, docs/ui-ux.md §10):
 *
 *  ┌ TitleBar ────────────────────────────────────────────────────┐
 *  │ ActivityBar │ SideBar │        Editor group        │ Agents  │
 *  │             │         ├────────────────────────────┤ (aux)   │
 *  │             │         │   Panel (terminal/…)       │         │
 *  └ StatusBar ───────────────────────────────────────────────────┘
 *
 * All chrome state lives in `workbenchStore`; nothing reaches into another
 * component's DOM to toggle it.
 */
export function Workbench(): JSX.Element {
  useUpdateNotifications();
  const initAccount = useAccountStore((st) => st.init);
  useEffect(() => initAccount(), [initAccount]);
  const initShared = useSharedStore((st) => st.init);
  useEffect(() => initShared(), [initShared]);
  const initChat = useChatStore((st) => st.init);
  useEffect(() => initChat(), [initChat]);
  const initInvitations = useInvitationsStore((st) => st.init);
  useEffect(() => initInvitations(), [initInvitations]);
  usePresenceReporter();
  useTeamSync();
  useTeammateHues();
  const workspace = useWorkspaceStore((s) => s.workspace);
  const loadState = useWorkspaceStore((s) => s.loadState);
  const restore = useWorkspaceStore((s) => s.restore);
  const openFolder = useWorkspaceStore((s) => s.openFolder);
  const handleFileChanged = useWorkspaceStore((s) => s.handleFileChanged);
  const refreshTree = useWorkspaceStore((s) => s.refresh);

  const sidebarOpen = useWorkbenchStore((s) => s.sidebarOpen);
  const auxBarOpen = useWorkbenchStore((s) => s.auxBarOpen);
  const previewOpen = useWorkbenchStore((s) => s.previewOpen);
  const panelOpen = useWorkbenchStore((s) => s.panelOpen);
  const panelMaximized = useWorkbenchStore((s) => s.panelMaximized);
  const zenMode = useWorkbenchStore((s) => s.zenMode);
  const sidebarView = useWorkbenchStore((s) => s.sidebarView);
  const peopleOpen = useWorkbenchStore((s) => s.peopleOpen);
  const layouts = useWorkbenchStore((s) => s.layouts);
  const setLayout = useWorkbenchStore((s) => s.setLayout);
  const toggleSidebar = useWorkbenchStore((s) => s.toggleSidebar);
  const togglePanel = useWorkbenchStore((s) => s.togglePanel);
  const toggleAuxBar = useWorkbenchStore((s) => s.toggleAuxBar);
  const showSidebarView = useWorkbenchStore((s) => s.showSidebarView);
  const setAuxBarOpen = useWorkbenchStore((s) => s.setAuxBarOpen);
  const openPanel = useWorkbenchStore((s) => s.openPanel);
  const toggleZenMode = useWorkbenchStore((s) => s.toggleZenMode);

  const openFile = useEditorStore((s) => s.openFile);
  const setTerminalWorkspace = useTerminalStore((s) => s.setWorkspace);
  const setGitWorkspace = useGitStore((s) => s.setWorkspace);
  const setAgentWorkspace = useAgentStore((s) => s.setWorkspace);
  const handleAgentEvent = useAgentStore((s) => s.handleAgentEvent);
  const setVerificationWorkspace = useVerificationStore((s) => s.setWorkspace);
  const updateVerificationJob = useVerificationStore((s) => s.updateJob);
  const setBrainWorkspace = useBrainStore((s) => s.setWorkspace);

  const [quickOpen, setQuickOpen] = useState<{ open: boolean; mode: QuickOpenMode }>({ open: false, mode: "files" });
  const [toolchainOpen, setToolchainOpen] = useState(false);
  const [permissionsOpen, setPermissionsOpen] = useState(false);
  const [limitsOpen, setLimitsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  const openQuickOpen = useCallback((mode: QuickOpenMode) => setQuickOpen({ open: true, mode }), []);
  const closeQuickOpen = useCallback(() => setQuickOpen((q) => ({ ...q, open: false })), []);

  // Boot: restore last workspace, theme + motion listeners.
  useEffect(() => {
    void restore();
    const unTheme = initThemeListener();
    const unMotion = useMotionStore.getState().initSystemListener();
    return () => {
      unTheme();
      unMotion();
    };
  }, [restore]);

  // Fan the active workspace out to every feature store.
  useEffect(() => {
    const id = workspace ? workspace.workspaceId : null;
    setTerminalWorkspace(id);
    setGitWorkspace(id);
    setAgentWorkspace(id);
    setVerificationWorkspace(id);
    setBrainWorkspace(id);
    usePreviewStore.getState().setWorkspace(id);
  }, [workspace, setTerminalWorkspace, setGitWorkspace, setAgentWorkspace, setVerificationWorkspace, setBrainWorkspace]);

  // Main-process push events.
  useEffect(() => {
    const unsubAgent = window.conflux.events.onAgentEvent((payload) => handleAgentEvent(payload));
    const unsubVerify = window.conflux.events.onVerificationStatusChanged((payload) => updateVerificationJob(payload.job));
    const unsubFiles = window.conflux.events.onWorkspaceFileChanged((event) => handleFileChanged(event));
    const unsubResume = window.conflux.events.onPowerResume?.(() => void refreshTree());
    const unsubDeepLink = window.conflux.events.onDeepLink((payload) => {
      toast.info(`Deep link: conflux://${payload.route}`, {
        description: Object.keys(payload.params).length ? JSON.stringify(payload.params) : undefined,
      });
    });
    return () => {
      unsubAgent();
      unsubVerify();
      unsubFiles();
      unsubResume?.();
      unsubDeepLink();
    };
  }, [handleAgentEvent, updateVerificationJob, handleFileChanged, refreshTree]);

  // Keyboard shortcuts (docs/ui-ux.md §64: centralised map).
  useEffect(() => {
    const reg = (
      id: string,
      label: string,
      key: string,
      handler: () => void,
      mods: { shift?: boolean; ctrlOrMeta?: boolean } = { ctrlOrMeta: true },
    ): (() => void) => shortcutRegistry.register({ id, label, key, ctrlOrMeta: mods.ctrlOrMeta ?? true, shift: mods.shift ?? false, handler });

    const unregisters = [
      reg("quick-open-commands", "Command Palette", "p", () => openQuickOpen("commands"), { ctrlOrMeta: true, shift: true }),
      reg("quick-open-files", "Quick Open Files", "p", () => setQuickOpen((q) => (q.open && q.mode === "files" ? { ...q, open: false } : { open: true, mode: "files" }))),
      reg("quick-open-symbols", "Go to Symbol", "t", () => openQuickOpen("symbols")),
      reg("workspace-open-folder", "Open Folder", "o", () => void openFolder()),
      reg("toggle-left-sidebar", "Toggle Primary Side Bar", "b", toggleSidebar),
      reg("toggle-bottom-panel", "Toggle Bottom Panel", "j", togglePanel),
      reg("toggle-right-panel", "Toggle Agent Panel", "b", toggleAuxBar, { ctrlOrMeta: true, shift: true }),
      reg("toggle-terminal", "Toggle Terminal", "`", () => {
        const s = useWorkbenchStore.getState();
        if (s.panelOpen && s.panelTab === "terminal") s.setPanelOpen(false);
        else s.openPanel("terminal");
      }),
      reg("view-explorer", "Show Explorer", "e", () => showSidebarView("files"), { ctrlOrMeta: true, shift: true }),
      reg("view-search", "Show Search", "f", () => showSidebarView("search"), { ctrlOrMeta: true, shift: true }),
      reg("view-git", "Show Source Control", "g", () => showSidebarView("git"), { ctrlOrMeta: true, shift: true }),
      reg("view-problems", "Show Problems", "m", () => openPanel("problems"), { ctrlOrMeta: true, shift: true }),
    ];
    const cleanup = initializeGlobalShortcuts();
    return () => {
      unregisters.forEach((u) => u());
      cleanup();
    };
  }, [openQuickOpen, openFolder, toggleSidebar, togglePanel, toggleAuxBar, showSidebarView, openPanel]);

  const runVerification = useCallback(
    async (taskType: "test" | "lint" | "typecheck" | "build") => {
      if (!workspace) {
        toast.warning("Open a folder before running verification.");
        return;
      }
      openPanel("verification");
      await window.conflux.verification.run({ workspaceId: workspace.workspaceId, taskType });
    },
    [workspace, openPanel],
  );

  const exportSupportBundle = useCallback(async () => {
    if (!workspace) return;
    const result = await window.conflux.app.exportSupportBundle({ workspaceId: workspace.workspaceId });
    if (result.ok) toast.success("Support bundle exported");
    else toast.error("Could not export support bundle", { description: result.error.message });
  }, [workspace]);

  const commandContext: CommandContext = useMemo(
    () => ({
      workspaceId: workspace ? workspace.workspaceId : null,
      openFolder: () => void openFolder(),
      openFile: (relPath) => void openFile(relPath),
      setSidebarTab: (tab) => {
        if (tab === "agents") useWorkbenchStore.getState().activate("agents");
        else showSidebarView(tab);
      },
      runVerification,
      openToolchain: () => setToolchainOpen(true),
      exportSupportBundle,
      openSymbolSearch: () => openQuickOpen("symbols"),
      openPermissions: () => setPermissionsOpen(true),
    }),
    [workspace, openFolder, openFile, setAuxBarOpen, showSidebarView, runVerification, exportSupportBundle, openQuickOpen],
  );

  const showSidebar = sidebarOpen && !zenMode;
  const showAux = auxBarOpen && !zenMode && !!workspace;
  const showPanel = panelOpen && !!workspace;
  const showPreview = previewOpen && !zenMode && !!workspace;
  const auxView = useAuxView();
  const auxRef = usePanelRef();
  useAuxPanelSizing(auxRef, auxView, showAux);

  return (
    <TooltipProvider delayDuration={350} skipDelayDuration={200}>
      <div className="app-shell flex h-screen w-screen flex-col overflow-hidden bg-surface-base text-fg">
        {!zenMode ? (
          <TitleBar
            onOpenQuickOpen={openQuickOpen}
            onRunVerification={(t) => void runVerification(t)}
            onOpenToolchain={() => setToolchainOpen(true)}
            onExportSupportBundle={() => void exportSupportBundle()}
            onOpenShortcuts={() => setShortcutsOpen(true)}
          />
        ) : null}
        <SessionExpiredBanner />

        <div className="flex min-h-0 flex-1">
          {!zenMode ? (
            <ActivityBar
              onOpenPermissions={() => setPermissionsOpen(true)}
              onOpenToolchain={() => setToolchainOpen(true)}
              onOpenLimits={() => setLimitsOpen(true)}
              onOpenSecurity={() => useSecurityStore.getState().setModalOpen(true)}
            />
          ) : null}

          <main className="flex min-h-0 min-w-0 flex-1" aria-label="Workbench">
            {loadState === "loading" ? (
              <div className="flex flex-1 items-center justify-center text-sm text-fg-subtle" role="status">
                Checking for a previously open workspace…
              </div>
            ) : (
              <ResizablePanelGroup
                orientation="horizontal"
                id="workbench-main"
                defaultLayout={layouts["workbench-main"]}
                onLayoutChanged={(layout, meta) => {
                  if (meta.isUserInteraction) setLayout("workbench-main", meta.requestedLayout ?? layout);
                }}
              >
                {showSidebar ? (
                  <ResizablePanel id="sidebar" defaultSize={300} minSize={200} maxSize="45%" className="bg-surface-raised">
                    <ErrorBoundary region="Side bar" resetKey={sidebarView}>
                      <SideBar />
                    </ErrorBoundary>
                  </ResizablePanel>
                ) : null}
                {showSidebar ? <ResizableHandle id="sash-sidebar" /> : null}

                <ResizablePanel id="center" minSize={320}>
                  {!workspace && peopleOpen ? (
                    // No folder yet: the People page explains what it needs (with a folder it is
                    // shown over the editor group instead).
                    <div className="relative h-full min-h-0">
                      <ErrorBoundary region="People">
                        <PeoplePage />
                      </ErrorBoundary>
                    </div>
                  ) : !workspace ? (
                    <WelcomeView onOpenCommandPalette={() => openQuickOpen("commands")} />
                  ) : (
                    <ResizablePanelGroup
                      orientation="vertical"
                      id="workbench-center"
                      defaultLayout={layouts["workbench-center"]}
                      onLayoutChanged={(layout, meta) => {
                        if (meta.isUserInteraction) setLayout("workbench-center", meta.requestedLayout ?? layout);
                      }}
                    >
                      {!panelMaximized ? (
                        <ResizablePanel id="editors" minSize={120}>
                          {/* Always a group, so opening the preview never remounts the editors. */}
                          <ResizablePanelGroup
                            orientation="horizontal"
                            id="workbench-editor-preview"
                            defaultLayout={layouts["workbench-editor-preview"]}
                            onLayoutChanged={(layout, meta) => {
                              if (meta.isUserInteraction) setLayout("workbench-editor-preview", meta.requestedLayout ?? layout);
                            }}
                          >
                            <ResizablePanel id="editor-group" minSize={240}>
                              <ErrorBoundary region="Editor">
                                <EditorArea workspaceId={workspace.workspaceId} />
                              </ErrorBoundary>
                            </ResizablePanel>
                            {showPreview ? <ResizableHandle id="sash-preview" /> : null}
                            {showPreview ? (
                              <ResizablePanel id="preview" defaultSize="45%" minSize={280}>
                                <ErrorBoundary region="Preview">
                                  <PreviewPane workspaceId={workspace.workspaceId} />
                                </ErrorBoundary>
                              </ResizablePanel>
                            ) : null}
                          </ResizablePanelGroup>
                        </ResizablePanel>
                      ) : null}
                      {showPanel && !panelMaximized ? <ResizableHandle id="sash-panel" /> : null}
                      {showPanel ? (
                        <ResizablePanel id="panel" defaultSize={240} minSize={100} className="border-t border-border-subtle">
                          <ErrorBoundary region="Panel">
                            <PanelArea workspaceId={workspace.workspaceId} />
                          </ErrorBoundary>
                        </ResizablePanel>
                      ) : null}
                    </ResizablePanelGroup>
                  )}
                </ResizablePanel>

                {showAux ? <ResizableHandle id="sash-aux" /> : null}
                {showAux ? (
                  <ResizablePanel
                    id="aux"
                    panelRef={auxRef}
                    defaultSize={auxWidthFor(auxView, window.innerWidth)}
                    minSize={auxView === "team" ? AUX_TEAM_MIN : AUX_AGENT_MIN}
                    maxSize="50%"
                    className="border-l border-border-subtle"
                  >
                    <AuxBar />
                  </ResizablePanel>
                ) : null}
              </ResizablePanelGroup>
            )}
          </main>
        </div>

        {!zenMode ? <StatusBar /> : null}

        {zenMode ? (
          <button
            type="button"
            onClick={toggleZenMode}
            className="fixed right-3 top-2 z-[50] rounded-md border border-border bg-surface-overlay px-2 py-1 text-xs text-fg-muted shadow-popover hover:text-fg"
          >
            Exit Zen Mode
          </button>
        ) : null}

        {/* Overlays */}
        <QuickOpenModal
          isOpen={quickOpen.open}
          workspaceId={workspace ? workspace.workspaceId : null}
          initialMode={quickOpen.mode}
          onClose={closeQuickOpen}
          onOpenFile={(relPath) => void openFile(relPath)}
          commandContext={commandContext}
        />
        <ToolchainModal isOpen={toolchainOpen} onClose={() => setToolchainOpen(false)} />
        <PermissionsManagerModal isOpen={permissionsOpen} onClose={() => setPermissionsOpen(false)} workspaceId={workspace ? workspace.workspaceId : null} />
        <ResourceManagementModal workspaceId={workspace ? workspace.workspaceId : undefined} />
        <AgentRecoveryModal workspaceId={workspace ? workspace.workspaceId : undefined} />
        <OfflineRecoveryModal workspaceId={workspace ? workspace.workspaceId : undefined} />
        <SecurityGovernanceModal />
        <MemoryManagementModal isOpen={limitsOpen} onClose={() => setLimitsOpen(false)} workspaceId={workspace ? workspace.workspaceId : undefined} />
        <ShortcutsDialog open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
        <ModelSettingsDialog />
        <UpdateDialog />
        <AccountDialog />
        <CloneRepositoryDialog />
        <GettingStartedDialog />
        <Toaster />
      </div>
    </TooltipProvider>
  );
}

// Keep tree-shaking honest: these stores are referenced by the status bar / activity bar.
void useResourceStore;
void useRecoveryStore;
