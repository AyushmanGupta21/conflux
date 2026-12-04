import { useExecutionStore } from "../execution/executionStore";
import { useResourceStore } from "../resource/resourceStore";
import { useRecoveryStore } from "../agent/recoveryStore";
import { useOfflineStore } from "../offline/offlineStore";
import { useSecurityStore } from "../security/securityStore";
import { useAuditStore } from "../audit/auditStore";
import { useObservabilityStore } from "../observability/observabilityStore";
import { usePerformanceStore } from "../performance/performanceStore";
import { useModelStore } from "../agent/modelStore";
import { useUpdateStore } from "../update/updateStore";
import { useAccountStore } from "../account/accountStore";
import { useCloneDialogStore } from "../git/cloneDialogStore";
import { usePreviewStore } from "../editor/preview/previewStore";
import { toast } from "../components/ui/toaster";
import { useWorkbenchStore } from "../workbench/workbenchStore";
import { useGettingStartedStore } from "../onboarding/gettingStartedStore";

export interface CommandContext {
  workspaceId: string | null;
  openFolder: () => void | Promise<void>;
  openFile: (relativePath: string) => void;
  setSidebarTab: (tab: "files" | "git" | "agents" | "problems" | "coordination" | "team" | "brain" | "provenance" | "issues" | "ci" | "observability" | "communication" | "deployment" | "mcp" | "remoteAgents" | "audit") => void;
  runVerification: (taskType: "test" | "lint" | "typecheck" | "build") => void | Promise<void>;
  openToolchain: () => void;
  exportSupportBundle: () => void | Promise<void>;
  openSymbolSearch: () => void;
  openPermissions?: () => void;
}

export type CommandCategory = "File" | "Git" | "Agent" | "Tasks" | "View" | "Markdown" | "Help" | "Offline" | "Security" | "Audit" | "Developer" | "Preview" | "Team" | "CONFLUX";

export interface CommandItem {
  id: string;
  title: string;
  category: CommandCategory;
  shortcut?: string;
  /** Available on the Welcome screen, before any folder is open. */
  global?: boolean;
  run: (context: CommandContext) => void | Promise<void>;
}

export const COMMANDS: CommandItem[] = [
  {
    id: "workspace.openFolder",
    global: true,
    title: "Open Folder…",
    category: "File",
    shortcut: "Ctrl+O",
    run: (ctx) => ctx.openFolder(),
  },
  {
    id: "git.clone",
    global: true,
    title: "Clone",
    category: "Git",
    run: () => useCloneDialogStore.getState().setOpen(true),
  },
  {
    id: "markdown.openPreviewToSide",
    title: "Open preview to the side",
    category: "Markdown",
    shortcut: "Ctrl+K V",
    run: () => {
      if (!usePreviewStore.getState().openForActive()) toast.info("Open a Markdown, HTML or SVG file to preview it.");
    },
  },
  {
    id: "preview.open",
    title: "Open live preview",
    category: "Preview",
    run: () => useWorkbenchStore.getState().setPreviewOpen(true),
  },
  {
    id: "preview.startDevServer",
    title: "Start dev server",
    category: "Preview",
    run: () => {
      useWorkbenchStore.getState().setPreviewOpen(true);
      // Loaded lazily: the preview store pulls in the terminal (xterm) module.
      void import("../preview/previewStore").then((m) => m.usePreviewStore.getState().startServer());
    },
  },
  {
    id: "preview.close",
    title: "Close live preview",
    category: "Preview",
    run: () => useWorkbenchStore.getState().setPreviewOpen(false),
  },
  {
    id: "view.showSessions",
    title: "Show Sessions",
    category: "View",
    run: () => useWorkbenchStore.getState().activate("sessions"),
  },
  {
    id: "view.showAgentsMap",
    title: "Show Agents Map",
    category: "View",
    run: () => useWorkbenchStore.getState().activate("agentsMap"),
  },
  {
    id: "view.showPeople",
    global: true,
    title: "Show People",
    category: "View",
    run: () => useWorkbenchStore.getState().activate("people"),
  },
  {
    id: "help.gettingStarted",
    global: true,
    title: "Getting Started",
    category: "Help",
    run: () => useGettingStartedStore.getState().setOpen(true),
  },
  {
    id: "view.showFiles",
    title: "Show Explorer",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("files"),
  },
  {
    id: "view.showGit",
    title: "Show Source Control",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("git"),
  },
  {
    id: "view.showAgents",
    title: "Show Agents",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("agents"),
  },
  {
    id: "view.showProblems",
    title: "Show Problems",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("problems"),
  },
  {
    id: "view.showCoordination",
    title: "Show Coordination",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("coordination"),
  },
  {
    id: "view.showTeam",
    title: "Show Team",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("team"),
  },
  {
    id: "team.catchUp",
    title: "Catch up on teammates' changes",
    category: "Team",
    run: async (ctx) => {
      ctx.setSidebarTab("team");
      const { catchUpNow } = await import("../team/catchUp");
      catchUpNow();
    },
  },
  {
    id: "view.showBrain",
    title: "Show Project Brain",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("brain"),
  },
  {
    id: "view.showProvenance",
    title: "Show Provenance",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("provenance"),
  },
  {
    id: "view.showIssues",
    title: "Show Issues",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("issues"),
  },
  {
    id: "view.showCi",
    title: "Show CI Pipelines",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("ci"),
  },
  {
    id: "view.showObservability",
    title: "Show Incidents",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("observability"),
  },
  {
    id: "view.showCommunication",
    title: "Show Notifications Channels",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("communication"),
  },
  {
    id: "view.showDeployment",
    title: "Show Deployments",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("deployment"),
  },
  {
    id: "view.showMcp",
    title: "Show MCP Servers",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("mcp"),
  },
  {
    id: "view.showRemoteAgents",
    title: "Show Remote Runners",
    category: "View",
    run: (ctx) => ctx.setSidebarTab("remoteAgents"),
  },
  {
    id: "verify.runTests",
    title: "Run Tests",
    category: "Tasks",
    run: (ctx) => ctx.runVerification("test"),
  },
  {
    id: "verify.runLint",
    title: "Run Lint",
    category: "Tasks",
    run: (ctx) => ctx.runVerification("lint"),
  },
  {
    id: "verify.runTypecheck",
    title: "Run Typecheck",
    category: "Tasks",
    run: (ctx) => ctx.runVerification("typecheck"),
  },
  {
    id: "verify.runBuild",
    title: "Run Build",
    category: "Tasks",
    run: (ctx) => ctx.runVerification("build"),
  },
  {
    id: "search.symbols",
    title: "Go to Symbol in Workspace…",
    category: "File",
    shortcut: "Ctrl+T",
    run: (ctx) => ctx.openSymbolSearch(),
  },
  {
    id: "toolchain.showInstalled",
    title: "Show Detected Toolchain",
    category: "Tasks",
    run: (ctx) => ctx.openToolchain(),
  },
  {
    id: "policy.managePermissions",
    title: "Manage Permissions",
    category: "Agent",
    run: (ctx) => ctx.openPermissions?.(),
  },
  {
    id: "agent.configureModel",
    global: true,
    title: "Configure Model…",
    category: "Agent",
    run: () => useModelStore.getState().setDialogOpen(true),
  },
  {
    id: "account.manage",
    global: true,
    title: "Sign In / Manage Devices…",
    category: "CONFLUX",
    run: () => useAccountStore.getState().setDialogOpen(true),
  },
  {
    id: "app.checkForUpdates",
    global: true,
    title: "Check for Updates…",
    category: "CONFLUX",
    run: () => {
      const store = useUpdateStore.getState();
      store.setDialogOpen(true);
      if (store.state && store.state.phase !== "unsupported") void store.check();
    },
  },
  {
    id: "agent.configurePlacement",
    title: "Configure Where Agents Run…",
    category: "Agent",
    run: (ctx) => {
      ctx.setSidebarTab("remoteAgents");
      useExecutionStore.getState().setPolicyModalOpen(true);
    },
  },
  {
    id: "agent.configureResources",
    title: "Configure Budgets and Concurrency…",
    category: "Agent",
    run: () => {
      useResourceStore.getState().setModalOpen(true);
    },
  },
  {
    id: "agent.viewRecovery",
    title: "Show Recovery and Checkpoints",
    category: "Agent",
    run: () => {
      useRecoveryStore.getState().setModalOpen(true);
    },
  },
  {
    id: "agent.recoverOrphans",
    title: "Clean Up Orphan Processes",
    category: "Agent",
    run: () => {
      void useRecoveryStore.getState().reapOrphans();
    },
  },
  {
    id: "offline.viewStatus",
    title: "Show Sync Status",
    category: "Offline",
    run: () => {
      useOfflineStore.getState().setModalOpen(true);
    },
  },
  {
    id: "offline.triggerSync",
    title: "Sync Now",
    category: "Offline",
    run: (ctx) => {
      void useOfflineStore.getState().triggerSync(ctx.workspaceId ?? undefined);
    },
  },
  {
    id: "offline.toggleSimulatedOffline",
    title: "Toggle Simulated Offline Mode",
    category: "Offline",
    run: () => {
      const current = useOfflineStore.getState().status;
      const next = current.connectivity === "offline" ? null : "offline";
      void useOfflineStore.getState().setSimulatedStatus(next);
    },
  },
  {
    id: "diagnostics.exportSupportBundle",
    title: "Export Support Bundle",
    category: "Help",
    run: (ctx) => ctx.exportSupportBundle(),
  },
  {
    id: "security.viewGovernance",
    title: "Manage Credentials and Privacy…",
    category: "Security",
    run: () => {
      useSecurityStore.getState().setActiveTab("credentials");
      useSecurityStore.getState().setModalOpen(true);
    },
  },
  {
    id: "security.scanSecrets",
    title: "Scan for Secrets",
    category: "Security",
    run: () => {
      useSecurityStore.getState().setActiveTab("scanner");
      useSecurityStore.getState().setModalOpen(true);
    },
  },
  {
    id: "security.runAuditSuite",
    title: "Run Security Audit",
    category: "Security",
    run: () => {
      useSecurityStore.getState().setActiveTab("audit");
      useSecurityStore.getState().setModalOpen(true);
      void useSecurityStore.getState().runAuditSuite();
    },
  },
  {
    id: "audit.showLog",
    title: "Show Audit Trail",
    category: "Audit",
    run: (ctx) => ctx.setSidebarTab("audit"),
  },
  {
    id: "audit.verifyChain",
    title: "Verify Audit Log Integrity",
    category: "Audit",
    run: async (ctx) => {
      ctx.setSidebarTab("audit");
      if (ctx.workspaceId) {
        await useAuditStore.getState().verifyIntegrity(ctx.workspaceId);
      }
    },
  },
  {
    id: "telemetry.showTraces",
    title: "Show Traces",
    category: "Developer",
    run: (ctx) => {
      ctx.setSidebarTab("observability");
      useObservabilityStore.getState().setActiveTab("traces");
    },
  },
  {
    id: "telemetry.showMetrics",
    title: "Show Metrics",
    category: "Developer",
    run: (ctx) => {
      ctx.setSidebarTab("observability");
      useObservabilityStore.getState().setActiveTab("metrics");
    },
  },
  {
    id: "perf.showBenchmarks",
    title: "Show Benchmarks",
    category: "Developer",
    run: (ctx) => {
      ctx.setSidebarTab("observability");
      useObservabilityStore.getState().setActiveTab("performance");
    },
  },
  {
    id: "perf.runBenchmarks",
    title: "Run Benchmarks",
    category: "Developer",
    run: async (ctx) => {
      ctx.setSidebarTab("observability");
      useObservabilityStore.getState().setActiveTab("performance");
      await usePerformanceStore.getState().runBenchmarks(false);
    },
  },
];
