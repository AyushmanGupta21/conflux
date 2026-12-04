import * as React from "react";
import {
  Search,
  Command,
  PanelLeft,
  PanelBottom,
  PanelRight,
  GitBranch,
  ArrowUp,
  ArrowDown,
  FolderOpen,
  Save,
  Terminal,
  Play,
  FlaskConical,
  Bot,
  Maximize2,
  HelpCircle,
  Keyboard,
  Bug,
  LifeBuoy,
} from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { Kbd } from "../components/ui/kbd";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuCheckboxItem,
} from "../components/ui/dropdown-menu";
import { useWorkbenchStore } from "./workbenchStore";
import { useWorkspaceStore } from "./workspaceStore";
import { useGitStore } from "../git/gitStore";
import { useEditorStore } from "../editor/editorStore";
import { PresenceLayer } from "../collaboration/PresenceLayer";
import { WindowControls } from "./WindowControls";
import { Mark } from "../components/brand/Logo";
import { TeamMenu } from "./TeamMenu";

export interface TitleBarProps {
  onOpenQuickOpen: (mode: "files" | "commands" | "symbols") => void;
  onRunVerification: (taskType: "test" | "lint" | "typecheck" | "build") => void;
  onOpenToolchain: () => void;
  onExportSupportBundle: () => void;
  onOpenShortcuts: () => void;
}

/**
 * Title bar (docs/ui-ux.md §14): visually quiet. Brand + menus on the left,
 * the command center in the middle, layout toggles on the right.
 */
export function TitleBar({ onOpenQuickOpen, onRunVerification, onOpenToolchain, onExportSupportBundle, onOpenShortcuts }: TitleBarProps): JSX.Element {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const openFolder = useWorkspaceStore((s) => s.openFolder);
  const sidebarOpen = useWorkbenchStore((s) => s.sidebarOpen);
  const panelOpen = useWorkbenchStore((s) => s.panelOpen);
  const auxBarOpen = useWorkbenchStore((s) => s.auxBarOpen);
  const toggleSidebar = useWorkbenchStore((s) => s.toggleSidebar);
  const togglePanel = useWorkbenchStore((s) => s.togglePanel);
  const toggleAuxBar = useWorkbenchStore((s) => s.toggleAuxBar);
  const openPanel = useWorkbenchStore((s) => s.openPanel);
  const showSidebarView = useWorkbenchStore((s) => s.showSidebarView);
  const toggleZenMode = useWorkbenchStore((s) => s.toggleZenMode);
  const zenMode = useWorkbenchStore((s) => s.zenMode);
  const currentBranch = useGitStore((s) => s.currentBranch);
  const ahead = useGitStore((s) => s.ahead);
  const behind = useGitStore((s) => s.behind);
  const activeRelativePath = useEditorStore((s) => s.activeRelativePath);
  const save = useEditorStore((s) => s.save);
  const closeTab = useEditorStore((s) => s.closeTab);
  const reopenLastClosed = useEditorStore((s) => s.reopenLastClosed);

  const menuTriggerClass =
    "h-[22px] rounded-[5px] px-2 text-[13px] text-fg-muted hover:bg-surface-active hover:text-fg data-[state=open]:bg-surface-active data-[state=open]:text-fg outline-none focus-visible:shadow-[var(--focus-ring)]";

  return (
    <header
      data-testid="workspace-header"
      data-tauri-drag-region
      className="workspace-header flex h-[var(--shell-titlebar-height)] shrink-0 select-none items-center border-b border-border-subtle bg-surface-base pl-2"
    >
      {/* App icon + menus */}
      <div className="flex items-center gap-0.5" data-tauri-drag-region>
        <span className="mr-2 flex items-center pl-1" role="img" aria-label="CONFLUX">
          <Mark size={16} strokeWidth={2.4} />
        </span>

        <nav aria-label="Application menu" className="flex items-center">
          <DropdownMenu>
            <DropdownMenuTrigger className={menuTriggerClass}>File</DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem shortcut="Ctrl+O" onSelect={() => void openFolder()}>
                <FolderOpen /> Open Folder…
              </DropdownMenuItem>
              <DropdownMenuItem shortcut="Ctrl+P" onSelect={() => onOpenQuickOpen("files")}>
                <Search /> Quick Open File…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem shortcut="Ctrl+S" disabled={!activeRelativePath} onSelect={() => activeRelativePath && void save(activeRelativePath)}>
                <Save /> Save
              </DropdownMenuItem>
              <DropdownMenuItem shortcut="Ctrl+W" disabled={!activeRelativePath} onSelect={() => activeRelativePath && closeTab(activeRelativePath)}>
                Close Editor
              </DropdownMenuItem>
              <DropdownMenuItem shortcut="Ctrl+Shift+T" onSelect={() => reopenLastClosed()}>
                Reopen Closed Editor
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => window.close()}>Exit</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu>
            <DropdownMenuTrigger className={menuTriggerClass}>View</DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[240px]">
              <DropdownMenuItem shortcut="Ctrl+Shift+P" onSelect={() => onOpenQuickOpen("commands")}>
                <Command /> Command Palette…
              </DropdownMenuItem>
              <DropdownMenuItem shortcut="Ctrl+T" onSelect={() => onOpenQuickOpen("symbols")}>
                Go to Symbol…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem checked={sidebarOpen} onCheckedChange={() => toggleSidebar()}>
                Primary Side Bar <Kbd className="ml-auto pl-4">Ctrl+B</Kbd>
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem checked={auxBarOpen} onCheckedChange={() => toggleAuxBar()}>
                Agent Panel <Kbd className="ml-auto pl-4">Ctrl+Shift+B</Kbd>
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem checked={panelOpen} onCheckedChange={() => togglePanel()}>
                Bottom Panel <Kbd className="ml-auto pl-4">Ctrl+J</Kbd>
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem checked={zenMode} onCheckedChange={() => toggleZenMode()}>
                Zen Mode <Kbd className="ml-auto pl-4">Ctrl+K Z</Kbd>
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => showSidebarView("files")}>Explorer</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => showSidebarView("search")}>Search</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => showSidebarView("git")}>Source Control</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => showSidebarView("team")}>Team</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => showSidebarView("coordination")}>Coordination</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => showSidebarView("brain")}>Project Brain</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openPanel("problems")}>Problems</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openPanel("terminal")}>Terminal</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <TeamMenu triggerClassName={menuTriggerClass} />

          <DropdownMenu>
            <DropdownMenuTrigger className={menuTriggerClass}>Go</DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem shortcut="Ctrl+P" onSelect={() => onOpenQuickOpen("files")}>
                Go to File…
              </DropdownMenuItem>
              <DropdownMenuItem shortcut="Ctrl+T" onSelect={() => onOpenQuickOpen("symbols")}>
                Go to Symbol in Workspace…
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => showSidebarView("git")}>Source Control</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => toggleAuxBar()}>
                <Bot /> Agents
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu>
            <DropdownMenuTrigger className={menuTriggerClass}>Run</DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={() => onRunVerification("test")}>
                <FlaskConical /> Run Tests
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onRunVerification("lint")}>
                <Play /> Run Lint
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onRunVerification("typecheck")}>
                <Play /> Run Typecheck
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onRunVerification("build")}>
                <Play /> Run Build
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={onOpenToolchain}>Detected Toolchain…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu>
            <DropdownMenuTrigger className={menuTriggerClass}>Terminal</DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem shortcut="Ctrl+`" onSelect={() => openPanel("terminal")}>
                <Terminal /> Toggle Terminal
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openPanel("problems")}>Problems</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openPanel("verification")}>Verification</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openPanel("timeline")}>Agent Timeline</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <DropdownMenu>
            <DropdownMenuTrigger className={menuTriggerClass}>Help</DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              <DropdownMenuItem onSelect={onOpenShortcuts}>
                <Keyboard /> Keyboard Shortcuts
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={onExportSupportBundle}>
                <LifeBuoy /> Export Support Bundle
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => onOpenQuickOpen("commands")}>
                <HelpCircle /> All Commands…
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => openPanel("problems")}>
                <Bug /> Diagnostics
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </nav>
      </div>

      {/* Command center */}
      <div className="flex min-w-0 flex-1 items-center justify-center gap-1 px-2" data-tauri-drag-region>
        <button
          type="button"
          id="quick-open-btn"
          data-testid="header-quickopen-btn"
          aria-label="Search files, commands, or agents (Ctrl+P)"
          onClick={() => onOpenQuickOpen("files")}
          className={cn(
            "group relative flex h-[22px] w-full max-w-[600px] items-center justify-center gap-1.5 rounded-[6px] border border-border-subtle bg-surface-hover px-2 text-[12px] text-fg-muted",
            "hover:bg-surface-hover hover:text-fg focus-visible:border-border-focus outline-none",
          )}
        >
          <Search className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{workspace ? workspace.workspaceName : "CONFLUX"}</span>
        </button>
      </div>

      {/* Context chips + layout toggles */}
      <div className="flex h-full items-center gap-1">
        <PresenceLayer />

        <div className="mr-1 flex items-center gap-0.5">
          <Tooltip content="Toggle Primary Sidebar" shortcut="Ctrl+B">
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="toggle-left-sidebar-btn"
              aria-label="Toggle Primary Sidebar (Ctrl+B)"
              aria-pressed={sidebarOpen}
              onClick={toggleSidebar}
              className={cn(sidebarOpen && "text-fg")}
            >
              <PanelLeft />
            </Button>
          </Tooltip>
          <Tooltip content="Toggle Bottom Panel" shortcut="Ctrl+J">
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="toggle-bottom-panel-btn"
              aria-label="Toggle Bottom Panel (Ctrl+J)"
              aria-pressed={panelOpen}
              onClick={togglePanel}
              className={cn(panelOpen && "text-fg")}
            >
              <PanelBottom />
            </Button>
          </Tooltip>
          <Tooltip content="Toggle Agent Panel" shortcut="Ctrl+Shift+B">
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="toggle-right-panel-btn"
              aria-label="Toggle Agent Panel (Ctrl+Shift+B)"
              aria-pressed={auxBarOpen}
              onClick={toggleAuxBar}
              className={cn(auxBarOpen && "text-fg")}
            >
              <PanelRight />
            </Button>
          </Tooltip>
          <Tooltip content="Zen Mode" shortcut="Ctrl+K Z">
            <Button variant="ghost" size="icon-sm" aria-label="Toggle Zen Mode" aria-pressed={zenMode} onClick={toggleZenMode}>
              <Maximize2 />
            </Button>
          </Tooltip>
        </div>
        <WindowControls />
      </div>
    </header>
  );
}
