import * as React from "react";
import { writeTerminalInput } from "./terminalInput";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Plus, Square, X, TerminalSquare, ChevronDown, RotateCcw } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { Kbd } from "../components/ui/kbd";
import { StatusChip } from "../components/ui/status-chip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu";
import { useTerminalStore, type TerminalTab } from "./terminalStore";
import { usePanelActionsSlot } from "../workbench/panelActionsSlot";
import { TerminalPane } from "./TerminalPane";

interface TerminalContainerProps {
  workspaceId: string;
}

/**
 * Terminal host. With no terminal: a centred empty state (icon, one line, a quiet New Terminal
 * button, the Ctrl+` hint). With terminals: a session tab strip sized like the editor tabs
 * (WAI-ARIA tabs: one tab stop, arrows move, Delete closes), the PTY panes below, and for a
 * terminal whose process ended a bar with Restart and Close. Sessions stay mounted while hidden
 * so output keeps streaming. The + / profile / interrupt actions render in the bottom panel's
 * tab bar when it offers a slot (VS Code), inline otherwise.
 */
export const TerminalContainer: React.FC<TerminalContainerProps> = ({ workspaceId }) => {
  const {
    sessions,
    activeSessionId,
    availableShells,
    defaultShellId,
    wslDistros,
    createTerminal,
    closeTerminal,
    restartTerminal,
    setActiveSession,
    handleSessionExit,
    restoreState,
  } = useTerminalStore();

  const hasRestoredRef = useRef(false);
  const tabRefs = useRef<Record<string, HTMLDivElement | null>>({});
  /** A tab chosen with the arrow keys keeps the focus in the strip (a click or a new terminal focuses the terminal). */
  const keepTabFocus = useRef(false);
  const actionsSlot = usePanelActionsSlot();

  useEffect(() => {
    return window.conflux.events.onTerminalExit(({ sessionId, exitCode }) =>
      handleSessionExit(sessionId, exitCode),
    );
  }, [handleSessionExit]);

  // Restore persisted tabs once per workspace (TASK-TERM-005).
  useEffect(() => {
    hasRestoredRef.current = false;
    void (async () => {
      await restoreState(workspaceId);
      hasRestoredRef.current = true;
    })();
  }, [workspaceId, restoreState]);

  // Debounced persistence of tab shape / order / active tab.
  useEffect(() => {
    if (!hasRestoredRef.current) return;
    const timer = setTimeout(() => {
      const activeIndex = sessions.findIndex((s) => s.id === activeSessionId);
      void window.conflux.terminal.saveState({
        workspaceId,
        state: {
          tabs: sessions.map((s) => ({
            shellId: s.shellId,
            title: s.title,
            wslDistro: s.wslDistro,
          })),
          activeIndex: activeIndex >= 0 ? activeIndex : null,
        },
      });
    }, 500);
    return () => clearTimeout(timer);
  }, [workspaceId, sessions, activeSessionId]);

  const defaultShellName =
    availableShells.find((s) => s.id === defaultShellId)?.displayName ?? "Terminal";
  const handleCreate = (): void => {
    keepTabFocus.current = false;
    void createTerminal(workspaceId);
  };
  // WSL is offered per distribution below, so the generic "wsl" shell entry is not repeated.
  const launchableShells = availableShells.filter((shell) => shell.id !== "wsl");

  // TASK-TERM-008: explicit interrupt for the active session (same byte as Ctrl+C).
  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const canInterrupt = !!activeSession && activeSession.state === "running";
  const handleInterrupt = (): void => {
    if (!activeSessionId || !canInterrupt) return;
    writeTerminalInput(activeSessionId, String.fromCharCode(3));
  };

  /** Tab keys (WAI-ARIA tabs with automatic activation): arrows/Home/End move, Delete closes. */
  const onTabsKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const index = sessions.findIndex((s) => s.id === activeSessionId);
    if (index < 0) return;
    const go = (next: number): void => {
      const target = sessions[(next + sessions.length) % sessions.length];
      if (!target) return;
      keepTabFocus.current = true;
      setActiveSession(target.id);
      tabRefs.current[target.id]?.focus();
    };
    switch (event.key) {
      case "ArrowRight":
        event.preventDefault();
        go(index + 1);
        break;
      case "ArrowLeft":
        event.preventDefault();
        go(index - 1);
        break;
      case "Home":
        event.preventDefault();
        go(0);
        break;
      case "End":
        event.preventDefault();
        go(sessions.length - 1);
        break;
      case "Delete": {
        event.preventDefault();
        const closing = sessions[index]!;
        const next = sessions[index + 1] ?? sessions[index - 1];
        void closeTerminal(closing.id).then(() => {
          if (next) tabRefs.current[next.id]?.focus();
        });
        break;
      }
      default:
        break;
    }
  };

  const actions = (
    <div className="terminal-actions flex shrink-0 items-center gap-1">
      <Tooltip content={`New Terminal (${defaultShellName})`}>
        <Button
          variant="ghost"
          size="icon-sm"
          className="terminal-new-button"
          onClick={handleCreate}
          aria-label="New terminal"
        >
          <Plus />
        </Button>
      </Tooltip>
      <DropdownMenu>
        <Tooltip content="Launch Profile…">
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Launch profile"
              data-testid="terminal-profile-menu"
            >
              <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end" className="min-w-52">
          {launchableShells.map((shell) => (
            <DropdownMenuItem
              key={shell.id}
              onSelect={() => {
                keepTabFocus.current = false;
                void createTerminal(workspaceId, shell.id);
              }}
              data-testid={`terminal-profile-${shell.id}`}
            >
              <TerminalSquare aria-hidden="true" />
              <span className="flex-1">{shell.displayName}</span>
              {shell.id === defaultShellId ? (
                <span className="text-2xs text-fg-subtle">default</span>
              ) : null}
            </DropdownMenuItem>
          ))}
          {wslDistros.length > 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>WSL</DropdownMenuLabel>
              {wslDistros.map((distro) => (
                <DropdownMenuItem
                  key={distro.name}
                  onSelect={() => {
                    keepTabFocus.current = false;
                    void createTerminal(workspaceId, "wsl", undefined, distro.name);
                  }}
                  data-testid={`terminal-profile-wsl-${distro.name}`}
                >
                  <TerminalSquare aria-hidden="true" />
                  <span className="flex-1">{distro.name}</span>
                  {distro.isDefault ? (
                    <span className="text-2xs text-fg-subtle">default</span>
                  ) : null}
                </DropdownMenuItem>
              ))}
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {sessions.length > 0 ? (
        <Tooltip content="Interrupt the active process" shortcut="Ctrl+C">
          <Button
            variant="ghost"
            size="icon-sm"
            className="terminal-interrupt-button"
            data-testid="terminal-interrupt-button"
            onClick={handleInterrupt}
            disabled={!canInterrupt}
            aria-label="Interrupt"
          >
            <Square className="fill-current text-danger" />
          </Button>
        </Tooltip>
      ) : null}
    </div>
  );

  return (
    <div
      className="terminal-container flex h-full min-h-0 flex-col bg-surface-terminal"
      data-testid="terminal-container"
    >
      {sessions.length > 0 || !actionsSlot ? (
        <div className="terminal-header flex h-[var(--shell-tab-height)] shrink-0 items-stretch bg-surface-base">
          <div
            className="terminal-tabs flex h-full min-w-0 flex-1 items-stretch overflow-x-auto border-b border-border-subtle"
            role="tablist"
            aria-label="Terminal sessions"
            onKeyDown={onTabsKeyDown}
          >
            {sessions.map((session) => (
              <SessionTab
                key={session.id}
                session={session}
                isActive={session.id === activeSessionId}
                tabRef={(el) => {
                  tabRefs.current[session.id] = el;
                }}
                onSelect={() => {
                  keepTabFocus.current = false;
                  setActiveSession(session.id);
                }}
                onClose={() => void closeTerminal(session.id)}
              />
            ))}
          </div>
          {actionsSlot ? null : <div className="flex items-center border-b border-border-subtle px-1.5">{actions}</div>}
        </div>
      ) : null}

      {actionsSlot ? createPortal(actions, actionsSlot) : null}

      <div className="terminal-body relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {sessions.length === 0 ? (
          <div
            className="terminal-empty flex h-full w-full flex-col items-center justify-center gap-3 px-4 text-center"
            data-testid="terminal-empty"
          >
            <TerminalSquare className="size-6 text-fg-subtle" strokeWidth={1.5} aria-hidden="true" />
            <p className="text-[13px] text-fg-muted">There are no open terminals.</p>
            <Button
              variant="secondary"
              size="sm"
              className="terminal-empty-new"
              data-testid="terminal-empty-new-btn"
              onClick={handleCreate}
              title={`New ${defaultShellName} terminal`}
            >
              <Plus /> New Terminal
            </Button>
            <p className="flex items-center gap-1.5 text-[11.5px] text-fg-subtle">
              Show or hide the terminal <Kbd>Ctrl+`</Kbd>
            </p>
          </div>
        ) : (
          <>
            {activeSession?.state === "exited" ? (
              <div
                className="terminal-exited-bar flex shrink-0 items-center gap-2 border-b border-border-subtle bg-surface-base px-3 py-1 text-xs text-fg-muted"
                role="status"
                data-testid="terminal-exited-bar"
              >
                <span className="min-w-0 flex-1 truncate">
                  The process exited{activeSession.exitCode !== undefined ? ` with code ${activeSession.exitCode}` : ""}.
                </span>
                <Button variant="secondary" size="xs" onClick={() => {
                    keepTabFocus.current = false;
                    void restartTerminal(workspaceId, activeSession.id);
                  }} data-testid="terminal-restart-btn">
                  <RotateCcw /> Restart
                </Button>
                <Button variant="ghost" size="xs" onClick={() => void closeTerminal(activeSession.id)}>
                  Close
                </Button>
              </div>
            ) : null}
            <div className="relative min-h-0 flex-1">
              {sessions.map((session) => (
                <TerminalPane
                  key={session.id}
                  sessionId={session.id}
                  isActive={session.id === activeSessionId}
                  focusOnActivate={!keepTabFocus.current}
                />
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
};

/** One terminal in the session strip, sized and styled like an editor tab. */
function SessionTab({
  session,
  isActive,
  tabRef,
  onSelect,
  onClose,
}: {
  session: TerminalTab;
  isActive: boolean;
  tabRef: (el: HTMLDivElement | null) => void;
  onSelect: () => void;
  onClose: () => void;
}): JSX.Element {
  const exited = session.state === "exited";
  return (
    <div
      ref={tabRef}
      role="tab"
      aria-selected={isActive}
      tabIndex={isActive ? 0 : -1}
      className={cn(
        "terminal-tab group relative flex h-full min-w-0 max-w-[280px] shrink-0 cursor-pointer select-none items-center gap-1.5 border-r border-border-subtle pl-2.5 pr-1.5 text-[13px] outline-none",
        isActive
          ? "terminal-tab-active -mb-px bg-surface-terminal text-fg-strong before:absolute before:inset-x-0 before:top-0 before:h-px before:bg-primary"
          : "bg-surface-base text-fg-muted hover:text-fg",
        "focus-visible:shadow-[inset_var(--focus-ring)]",
      )}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      onAuxClick={(e) => {
        if (e.button === 1) onClose();
      }}
      title={exited ? `${session.title} (exited with code ${session.exitCode ?? "?"})` : session.title}
      data-testid={`terminal-tab-${session.id}`}
      data-state={session.state}
    >
      <TerminalSquare className={cn("size-3.5 shrink-0", exited ? "text-fg-subtle" : "text-live")} aria-hidden="true" />
      <span className={cn("terminal-tab-title truncate", exited && "text-fg-muted")}>{session.title}</span>
      {exited ? (
        <StatusChip
          tone={session.exitCode && session.exitCode !== 0 ? "failed" : "offline"}
          label="Exited"
          className="terminal-tab-exited shrink-0"
          title={`Exit code: ${session.exitCode ?? "unknown"}`}
        />
      ) : null}
      <Tooltip content="Close terminal">
        <button
          type="button"
          tabIndex={-1}
          className={cn(
            "terminal-tab-close flex size-5 shrink-0 items-center justify-center rounded-sm text-fg-subtle transition-ui hover:bg-surface-active hover:text-fg",
            isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100",
          )}
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          aria-label={`Close ${session.title}`}
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  );
}
