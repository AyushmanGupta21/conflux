import * as React from "react";
import {
  GitBranch,
  ArrowUp,
  ArrowDown,
  CircleX,
  TriangleAlert,
  ArrowDownToLine,
  RotateCcw,
  AlertTriangle,
  Users,
  CloudOff,
  Eye,
  RefreshCw,
} from "lucide-react";
import { cn } from "../lib/cn";
import { Tooltip } from "../components/ui/tooltip";
import { StatusIcon, toVisualStatus } from "../components/ui/status-indicator";
import { useWorkbenchStore } from "./workbenchStore";
import { useWorkspaceStore } from "./workspaceStore";
import { useGitStore } from "../git/gitStore";
import { useVerificationStore } from "../verification/verificationStore";
import { useAgentStore } from "../agent/agentStore";
import { useEditorStore } from "../editor/editorStore";
import { useCollabStatus } from "../editor/collabStatus";
import { VerificationBadge } from "../verification/VerificationBadge";
import { useTeamVerifyLabel } from "../team/TeamVerifyStatus";
import { OfflineStatusIndicator } from "../offline/OfflineStatusIndicator";
import { useUpdateStore } from "../update/updateStore";
import { useAccountStore } from "../account/accountStore";
import { useSharedStore } from "../shared/sharedStore";
import { useLinkedProjectId, useTeammates } from "../shared/presence";
import { languageLabel } from "../editor/languages";

function StatusItem({
  className,
  tooltip,
  shortcut,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { tooltip: string; shortcut?: string }): JSX.Element {
  return (
    <Tooltip content={tooltip} shortcut={shortcut} side="top">
      <button
        type="button"
        className={cn(
          "inline-flex h-full items-center gap-1 rounded-sm px-1.5 text-[11px] text-fg-muted transition-ui hover:bg-surface-hover hover:text-fg outline-none focus-visible:shadow-[var(--focus-ring)]",
          "[&_svg]:size-3",
          className,
        )}
        {...props}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/**
 * Status bar (docs/ui-ux.md §20), laid out like the website's: branch · team sync · who is here ·
 * problems · agent activity on the left; checks, shared-file state, position, language and
 * encoding on the right. Like VS Code, it only shows live state — workspace tools and
 * appearance live in the Settings (gear) menu.
 */
export function StatusBar(): JSX.Element {
  const workspace = useWorkspaceStore((s) => s.workspace);
  const showSidebarView = useWorkbenchStore((s) => s.showSidebarView);
  const openPanel = useWorkbenchStore((s) => s.openPanel);
  const toggleAuxBar = useWorkbenchStore((s) => s.toggleAuxBar);
  const isGitRepo = useGitStore((s) => s.isGitRepo);
  const branch = useGitStore((s) => s.currentBranch);
  const ahead = useGitStore((s) => s.ahead);
  const behind = useGitStore((s) => s.behind);
  const latestJob = useVerificationStore((s) => s.latestJob);
  const activeRun = useAgentStore((s) => s.activeRun);
  const agents = useAgentStore((s) => s.agents);
  const selectedAgentId = useAgentStore((s) => s.selectedAgentId);
  const activeCursor = useEditorStore((s) => s.activeCursor);
  const activeRelativePath = useEditorStore((s) => s.activeRelativePath);
  const teamVerify = useTeamVerifyLabel();

  const diagnostics = latestJob?.diagnostics ?? [];
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;
  const selectedAgent = agents.find((a) => a.agentId === selectedAgentId);
  const agentStatus = activeRun ? toVisualStatus(activeRun.status) : null;

  return (
    <footer
      role="contentinfo"
      aria-label="Status bar"
      className="flex h-[var(--shell-statusbar-height)] shrink-0 select-none items-stretch justify-between gap-2 border-t border-border-subtle bg-surface-raised px-1.5 text-[11px] text-fg-muted"
    >
      <div className="flex min-w-0 items-stretch gap-0.5">
        {workspace && isGitRepo ? (
          <StatusItem tooltip="Source Control" onClick={() => showSidebarView("git")} data-testid="statusbar-git-branch">
            <GitBranch />
            <span className="max-w-[160px] truncate">{branch ?? "HEAD"}</span>
            {ahead > 0 ? (
              <span className="inline-flex items-center text-warn">
                <ArrowUp />
                {ahead}
              </span>
            ) : null}
            {behind > 0 ? (
              <span className="inline-flex items-center text-warn">
                <ArrowDown />
                {behind}
              </span>
            ) : null}
          </StatusItem>
        ) : null}

        <OfflineStatusIndicator workspaceId={workspace?.workspaceId} />

        <TeamSyncItem onOpen={() => showSidebarView("team")} />

        <StatusItem
          tooltip="Problems"
          shortcut="Ctrl+Shift+M"
          onClick={() => openPanel("problems")}
          className={cn(errorCount > 0 && "text-danger")}
          data-testid="statusbar-problems"
        >
          <CircleX className={cn(errorCount > 0 && "text-danger")} />
          <span className="tabular-nums">{errorCount}</span>
          <TriangleAlert className={cn("ml-1", warningCount > 0 && "text-warn")} />
          <span className="tabular-nums">{warningCount}</span>
        </StatusItem>


        {activeRun && agentStatus ? (
          <StatusItem tooltip="Agent activity — open agent panel" onClick={toggleAuxBar} data-testid="statusbar-agent-activity">
            <StatusIcon status={agentStatus} size="xs" />
            <span className="truncate">
              {selectedAgent?.name ?? "Agent"} · {agentStatus === "working" ? "working" : agentStatus}
            </span>
          </StatusItem>
        ) : null}
      </div>

      <div className="flex min-w-0 items-stretch gap-0.5">
        {workspace ? <VerificationBadge onOpenDetails={() => openPanel("verification")} team={teamVerify} /> : null}

        <CollabStatusItem path={activeRelativePath} onOpen={() => showSidebarView("shared")} />

        {activeRelativePath && activeCursor ? (
          <span className="inline-flex items-center px-1.5 text-[11px] tabular-nums" aria-label="Cursor position">
            Ln {activeCursor.lineNumber}, Col {activeCursor.column}
          </span>
        ) : null}

        {activeRelativePath ? (
          <>
            <span className="inline-flex items-center px-1.5" data-testid="statusbar-language" aria-label="Language">
              {languageLabel(activeRelativePath)}
            </span>
            {/* Files are read and written as UTF-8 text. */}
            <span className="inline-flex items-center px-1.5" data-testid="statusbar-encoding" aria-label="Encoding">
              UTF-8
            </span>
          </>
        ) : null}

        <UpdateStatusItem />
      </div>
    </footer>
  );
}

/**
 * The shared project linked to this folder: whether it is in sync with the team ("Synced") and
 * who is here, as on the website. Nothing when signed out or the folder is not shared.
 */
function TeamSyncItem({ onOpen }: { onOpen: () => void }): JSX.Element | null {
  const projectId = useLinkedProjectId();
  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  const accountOffline = useAccountStore((s) => s.state?.offline ?? false);
  const realtime = useSharedStore((s) => s.realtimeStatus);
  const teammates = useTeammates(projectId);
  if (!projectId || !signedIn) return null;
  const state = accountOffline ? "offline" : realtime === "live" ? "synced" : realtime === "connecting" ? "connecting" : "offline";
  const names = teammates.map((m) => m.display_name);
  const shown = names.slice(0, 3).join(", ") + (names.length > 3 ? ` +${names.length - 3}` : "");
  return (
    <>
      <StatusItem
        tooltip={state === "synced" ? "Synced with your team" : state === "connecting" ? "Reconnecting to your team…" : "Offline: changes sync when you reconnect"}
        onClick={onOpen}
        className={cn(state === "offline" && "text-warn")}
        data-testid="statusbar-sync"
        data-state={state}
      >
        {state === "offline" ? <CloudOff /> : <RefreshCw className={cn(state === "connecting" && "animate-spin-slow")} />}
        <span>{state === "synced" ? "Synced" : state === "connecting" ? "Connecting…" : "Offline"}</span>
      </StatusItem>
      {names.length > 0 ? (
        <StatusItem tooltip={`Here now: ${names.join(", ")}`} onClick={onOpen} data-testid="statusbar-people">
          <Users />
          <span className="max-w-[220px] truncate">{shown}</span>
        </StatusItem>
      ) : null}
    </>
  );
}

/**
 * Shared-editing state of the active file (TASK-COLLAB-009), as quiet status-bar text the way
 * VS Code Live Share reports its session — never floating over the editor or its minimap.
 * Color only when it matters: offline edits waiting to sync are amber.
 */
function CollabStatusItem({ path, onOpen }: { path: string | null; onOpen: () => void }): JSX.Element | null {
  const status = useCollabStatus((s) => (path ? (s.byPath[path] ?? s.byPath[path.split("\\").join("/")]) : undefined));
  if (!status) return null;
  const state = !status.canEdit ? "view" : status.live ? "live" : "offline";
  const tooltip =
    state === "view"
      ? "View only: you can read this shared file but not edit it"
      : state === "live"
        ? "Shared live: teammates with this file open see your edits as you type"
        : "Offline: your edits are kept and will sync when you reconnect";
  return (
    <StatusItem tooltip={tooltip} onClick={onOpen} className={cn(state === "offline" && "text-warn")} data-testid="collab-status" data-live={status.live}>
      {state === "view" ? <Eye /> : state === "live" ? <Users /> : <CloudOff />}
      <span>{state === "view" ? "View only" : state === "live" ? "Live · shared" : "Offline · will sync"}</span>
    </StatusItem>
  );
}

/** Appears only when there is something to act on: an available, downloading, ready or failed update. */
function UpdateStatusItem(): JSX.Element | null {
  const state = useUpdateStore((s) => s.state);
  const open = (): void => useUpdateStore.getState().setDialogOpen(true);
  if (!state) return null;
  const version = state.availableVersion ?? "";
  switch (state.phase) {
    case "available":
      return (
        <StatusItem tooltip={`CONFLUX ${version} is available`} data-testid="update-status-item" onClick={open} className="text-primary">
          <ArrowDownToLine />
          <span>Update</span>
        </StatusItem>
      );
    case "downloading":
      return (
        <StatusItem tooltip={`Downloading CONFLUX ${version}`} data-testid="update-status-item" onClick={open}>
          <ArrowDownToLine className="animate-pulse-soft" />
          <span className="tabular-nums">{Math.round(state.progress?.percent ?? 0)}%</span>
        </StatusItem>
      );
    case "downloaded":
      return (
        <StatusItem tooltip={`Restart to update to ${version}`} data-testid="update-status-item" onClick={open} className="text-success">
          <RotateCcw />
          <span>{state.restartPending ? "Restart pending" : "Restart to update"}</span>
        </StatusItem>
      );
    case "error":
      return (
        <StatusItem tooltip={state.error?.message ?? "Update failed"} data-testid="update-status-item" onClick={open} className="text-warn">
          <AlertTriangle />
          <span className="sr-only-a11y">Update failed</span>
        </StatusItem>
      );
    default:
      return null;
  }
}
