import { describe, expect, it, vi } from "vitest";
import { COMMANDS, CommandCategory, CommandContext, CommandItem } from "./commandRegistry";

describe("Command Registry Unit Tests (TASK-UNIT command registry)", () => {
  const categories: CommandCategory[] = ["File", "Git", "Agent", "Tasks", "View", "Markdown", "Help", "Offline", "Security", "Audit", "Developer", "Preview", "Team", "CONFLUX"];

  it("ensures all command IDs are unique and non-empty", () => {
    const ids = new Set<string>();
    for (const cmd of COMMANDS) {
      expect(cmd.id).toBeDefined();
      expect(cmd.id.trim().length).toBeGreaterThan(0);
      expect(ids.has(cmd.id)).toBe(false);
      ids.add(cmd.id);
    }
  });

  it("ensures all commands have valid titles and known categories", () => {
    for (const cmd of COMMANDS) {
      expect(cmd.title).toBeDefined();
      expect(cmd.title.trim().length).toBeGreaterThan(0);
      expect(categories).toContain(cmd.category);
    }
  });

  it("ensures shortcuts adhere to standard accelerator syntax if defined", () => {
    // An optional second chord part, e.g. "Ctrl+K V".
    const shortcutRegex = /^(Ctrl|Cmd|Alt|Shift)(\+(Ctrl|Cmd|Alt|Shift))*(\+[A-Za-z0-9`~-]+)( ((Ctrl|Cmd|Alt|Shift)\+)*[A-Za-z0-9`~-]+)?$/;
    for (const cmd of COMMANDS) {
      if (cmd.shortcut) {
        expect(cmd.shortcut).toMatch(shortcutRegex);
      }
    }
  });

  it("successfully invokes File commands on context", async () => {
    const openFolderMock = vi.fn();
    const openSymbolSearchMock = vi.fn();
    const ctx: CommandContext = {
      workspaceId: "ws-123",
      openFolder: openFolderMock,
      openFile: vi.fn(),
      setSidebarTab: vi.fn(),
      runVerification: vi.fn(),
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: openSymbolSearchMock,
    };

    const openFolderCmd = COMMANDS.find((c) => c.id === "workspace.openFolder")!;
    await openFolderCmd.run(ctx);
    expect(openFolderMock).toHaveBeenCalledTimes(1);

    const symbolCmd = COMMANDS.find((c) => c.id === "search.symbols")!;
    await symbolCmd.run(ctx);
    expect(openSymbolSearchMock).toHaveBeenCalledTimes(1);
  });

  it("successfully routes View tab switches across all registered views", async () => {
    const setSidebarTabMock = vi.fn();
    const ctx: CommandContext = {
      workspaceId: "ws-123",
      openFolder: vi.fn(),
      openFile: vi.fn(),
      setSidebarTab: setSidebarTabMock,
      runVerification: vi.fn(),
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: vi.fn(),
    };

    const viewTabTests: Array<{ id: string; expectedTab: string }> = [
      { id: "view.showFiles", expectedTab: "files" },
      { id: "view.showGit", expectedTab: "git" },
      { id: "view.showAgents", expectedTab: "agents" },
      { id: "view.showProblems", expectedTab: "problems" },
      { id: "view.showCoordination", expectedTab: "coordination" },
      { id: "view.showTeam", expectedTab: "team" },
      { id: "view.showBrain", expectedTab: "brain" },
      { id: "view.showProvenance", expectedTab: "provenance" },
      { id: "view.showIssues", expectedTab: "issues" },
      { id: "view.showCi", expectedTab: "ci" },
      { id: "view.showObservability", expectedTab: "observability" },
      { id: "view.showCommunication", expectedTab: "communication" },
      { id: "view.showDeployment", expectedTab: "deployment" },
      { id: "view.showMcp", expectedTab: "mcp" },
      { id: "view.showRemoteAgents", expectedTab: "remoteAgents" },
    ];

    for (const { id, expectedTab } of viewTabTests) {
      const cmd = COMMANDS.find((c) => c.id === id);
      expect(cmd).toBeDefined();
      await cmd!.run(ctx);
      expect(setSidebarTabMock).toHaveBeenLastCalledWith(expectedTab);
    }
  });

  it("View: Show Sessions opens the Sessions home over the editor group", async () => {
    const { useWorkbenchStore } = await import("../workbench/workbenchStore");
    useWorkbenchStore.getState().setSessionsOpen(false);
    const ctx: CommandContext = {
      workspaceId: "ws-123",
      openFolder: vi.fn(),
      openFile: vi.fn(),
      setSidebarTab: vi.fn(),
      runVerification: vi.fn(),
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: vi.fn(),
    };
    const cmd = COMMANDS.find((c) => c.id === "view.showSessions");
    expect(cmd).toMatchObject({ title: "Show Sessions", category: "View" });
    await cmd!.run(ctx);
    expect(useWorkbenchStore.getState().sessionsOpen).toBe(true);
    expect(ctx.setSidebarTab).not.toHaveBeenCalled();
  });

  it("View: Show Agents Map opens the agents map over the editor group, in place of the Sessions home", async () => {
    const { useWorkbenchStore } = await import("../workbench/workbenchStore");
    useWorkbenchStore.getState().setAgentsMapOpen(false);
    useWorkbenchStore.getState().setSessionsOpen(true);
    const ctx: CommandContext = {
      workspaceId: "ws-123",
      openFolder: vi.fn(),
      openFile: vi.fn(),
      setSidebarTab: vi.fn(),
      runVerification: vi.fn(),
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: vi.fn(),
    };
    const cmd = COMMANDS.find((c) => c.id === "view.showAgentsMap");
    expect(cmd).toMatchObject({ title: "Show Agents Map", category: "View" });
    await cmd!.run(ctx);
    expect(useWorkbenchStore.getState().agentsMapOpen).toBe(true);
    expect(useWorkbenchStore.getState().sessionsOpen).toBe(false);
    expect(ctx.setSidebarTab).not.toHaveBeenCalled();
    // And back: the Sessions home replaces the map.
    useWorkbenchStore.getState().activate("sessions");
    expect(useWorkbenchStore.getState().sessionsOpen).toBe(true);
    expect(useWorkbenchStore.getState().agentsMapOpen).toBe(false);
  });

  it("View: Show People opens the People page (also before a folder is open) and closes Sessions", async () => {
    const { useWorkbenchStore } = await import("../workbench/workbenchStore");
    useWorkbenchStore.getState().setSessionsOpen(true);
    const ctx: CommandContext = {
      workspaceId: null,
      openFolder: vi.fn(),
      openFile: vi.fn(),
      setSidebarTab: vi.fn(),
      runVerification: vi.fn(),
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: vi.fn(),
    };
    const cmd = COMMANDS.find((c) => c.id === "view.showPeople");
    expect(cmd).toMatchObject({ title: "Show People", category: "View", global: true });
    await cmd!.run(ctx);
    expect(useWorkbenchStore.getState().peopleOpen).toBe(true);
    expect(useWorkbenchStore.getState().sessionsOpen).toBe(false);
    // Sessions and People share the editor group: opening one closes the other.
    useWorkbenchStore.getState().activate("sessions");
    expect(useWorkbenchStore.getState().peopleOpen).toBe(false);
    expect(useWorkbenchStore.getState().sessionsOpen).toBe(true);
  });

  it("the three editor-group pages are exclusive: Sessions, Agents map and People", async () => {
    const { useWorkbenchStore } = await import("../workbench/workbenchStore");
    const open = () => {
      const s = useWorkbenchStore.getState();
      return [s.sessionsOpen, s.agentsMapOpen, s.peopleOpen];
    };
    useWorkbenchStore.getState().activate("agentsMap");
    expect(open()).toEqual([false, true, false]);
    useWorkbenchStore.getState().activate("people");
    expect(open()).toEqual([false, false, true]);
    useWorkbenchStore.getState().setAgentsMapOpen(true);
    expect(open()).toEqual([false, true, false]);
    useWorkbenchStore.getState().setSessionsOpen(true);
    expect(open()).toEqual([true, false, false]);
  });

  it("Help: Getting Started opens the checklist", async () => {
    const { useGettingStartedStore } = await import("../onboarding/gettingStartedStore");
    useGettingStartedStore.getState().setOpen(false);
    const cmd = COMMANDS.find((c) => c.id === "help.gettingStarted");
    expect(cmd).toMatchObject({ title: "Getting Started", category: "Help", global: true });
    await cmd!.run({
      workspaceId: null,
      openFolder: vi.fn(),
      openFile: vi.fn(),
      setSidebarTab: vi.fn(),
      runVerification: vi.fn(),
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: vi.fn(),
    });
    expect(useGettingStartedStore.getState().open).toBe(true);
  });

  it("successfully invokes verification runner commands", async () => {
    const runVerificationMock = vi.fn();
    const ctx: CommandContext = {
      workspaceId: "ws-123",
      openFolder: vi.fn(),
      openFile: vi.fn(),
      setSidebarTab: vi.fn(),
      runVerification: runVerificationMock,
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: vi.fn(),
    };

    const verifications: Array<{ id: string; expectedType: string }> = [
      { id: "verify.runTests", expectedType: "test" },
      { id: "verify.runLint", expectedType: "lint" },
      { id: "verify.runTypecheck", expectedType: "typecheck" },
      { id: "verify.runBuild", expectedType: "build" },
    ];

    for (const { id, expectedType } of verifications) {
      const cmd = COMMANDS.find((c) => c.id === id);
      expect(cmd).toBeDefined();
      await cmd!.run(ctx);
      expect(runVerificationMock).toHaveBeenLastCalledWith(expectedType);
    }
  });

  it("safely handles optional context functions like openPermissions", async () => {
    const openPermissionsMock = vi.fn();
    const ctxWithPermissions: CommandContext = {
      workspaceId: "ws-123",
      openFolder: vi.fn(),
      openFile: vi.fn(),
      setSidebarTab: vi.fn(),
      runVerification: vi.fn(),
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: vi.fn(),
      openPermissions: openPermissionsMock,
    };

    const cmd = COMMANDS.find((c) => c.id === "policy.managePermissions")!;
    expect(cmd).toBeDefined();

    await cmd.run(ctxWithPermissions);
    expect(openPermissionsMock).toHaveBeenCalledTimes(1);

    // Run without optional handler present
    const ctxWithoutPermissions: CommandContext = {
      workspaceId: "ws-123",
      openFolder: vi.fn(),
      openFile: vi.fn(),
      setSidebarTab: vi.fn(),
      runVerification: vi.fn(),
      openToolchain: vi.fn(),
      exportSupportBundle: vi.fn(),
      openSymbolSearch: vi.fn(),
    };

    expect(() => cmd.run(ctxWithoutPermissions)).not.toThrow();
  });
});
