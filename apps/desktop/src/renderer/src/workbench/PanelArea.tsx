import * as React from "react";
import { lazy, Suspense } from "react";
import { Terminal, CircleAlert, FlaskConical, Activity, X, Maximize2, Minimize2, Bot } from "lucide-react";
import { cn } from "../lib/cn";
import { Button } from "../components/ui/button";
import { Tooltip } from "../components/ui/tooltip";
import { CountBadge } from "../components/ui/badge";
import { EmptyState } from "../components/ui/empty-state";
import { useWorkbenchStore, type PanelTab } from "./workbenchStore";
import { PanelActionsSlotContext } from "./panelActionsSlot";
import { useVerificationStore } from "../verification/verificationStore";
import { useAgentStore } from "../agent/agentStore";
import { ProblemsPanel } from "../verification/ProblemsPanel";
import { VerificationStateView } from "../verification/VerificationStateView";
import { TimelineList } from "../agent/TimelineList";

const TerminalContainer = lazy(() => import("../terminal/TerminalContainer").then((m) => ({ default: m.TerminalContainer })));

const TABS: Array<{ id: PanelTab; label: string; icon: React.ElementType; testId: string }> = [
  { id: "terminal", label: "Terminal", icon: Terminal, testId: "bottom-tab-terminal" },
  { id: "problems", label: "Problems", icon: CircleAlert, testId: "bottom-tab-problems" },
  { id: "verification", label: "Verification", icon: FlaskConical, testId: "bottom-tab-verification" },
  { id: "timeline", label: "Timeline", icon: Activity, testId: "bottom-tab-timeline" },
];

/** Bottom panel (docs/ui-ux.md §98 "TERMINAL / TESTS / OUTPUT"). */
export function PanelArea({ workspaceId }: { workspaceId: string }): JSX.Element {
  const panelTab = useWorkbenchStore((s) => s.panelTab);
  const setPanelTab = useWorkbenchStore((s) => s.setPanelTab);
  const setPanelOpen = useWorkbenchStore((s) => s.setPanelOpen);
  const panelMaximized = useWorkbenchStore((s) => s.panelMaximized);
  const togglePanelMaximized = useWorkbenchStore((s) => s.togglePanelMaximized);
  const problemCount = useVerificationStore((s) => s.latestJob?.diagnostics.length ?? 0);
  const timeline = useAgentStore((s) => s.timeline);
  const [terminalActionsSlot, setTerminalActionsSlot] = React.useState<HTMLElement | null>(null);
  const tabRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});

  /** WAI-ARIA tabs: one tab stop; arrows, Home and End move between the panel's views. */
  const onTabsKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const index = TABS.findIndex((t) => t.id === panelTab);
    const go = (next: number): void => {
      const tab = TABS[(next + TABS.length) % TABS.length]!;
      setPanelTab(tab.id);
      tabRefs.current[tab.id]?.focus();
    };
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      go(index + (event.key === "ArrowRight" ? 1 : -1));
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      go(event.key === "Home" ? 0 : TABS.length - 1);
    }
  };

  return (
    <section
      className="bottom-panel animate-panel-bottom flex h-full min-h-0 flex-col border-t border-border-subtle bg-surface-base"
      data-testid="bottom-panel"
      aria-label="Bottom panel"
    >
      <div className="flex h-[var(--shell-panel-header-height)] shrink-0 items-center gap-2 pl-2 pr-1.5">
        <div className="flex h-full min-w-0 items-center overflow-x-auto" role="tablist" aria-label="Bottom panel tabs" onKeyDown={onTabsKeyDown}>
          {TABS.map((tab) => {
            const isActive = tab.id === panelTab;
            return (
              <button
                key={tab.id}
                ref={(el) => {
                  tabRefs.current[tab.id] = el;
                }}
                type="button"
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                data-testid={tab.testId}
                onClick={() => setPanelTab(tab.id)}
                className={cn(
                  "relative inline-flex h-full shrink-0 items-center gap-1.5 px-2.5 text-[11px] uppercase outline-none transition-colors focus-visible:shadow-[inset_var(--focus-ring)]",
                  isActive ? "text-fg-strong" : "text-fg-muted hover:text-fg",
                  "after:absolute after:inset-x-2.5 after:bottom-[5px] after:h-px",
                  isActive ? "after:bg-[var(--border-focus)]" : "after:bg-transparent",
                )}
              >
                {tab.label}
                {tab.id === "problems" ? <CountBadge count={problemCount} tone={problemCount > 0 ? "danger" : "neutral"} /> : null}
                {tab.id === "timeline" && timeline.length > 0 ? <CountBadge count={timeline.length} tone="neutral" /> : null}
              </button>
            );
          })}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {panelTab === "terminal" ? (
            <>
              <div ref={setTerminalActionsSlot} className="flex items-center gap-1" data-testid="panel-terminal-actions" />
              <span className="mx-1 h-4 w-px bg-border-subtle" aria-hidden="true" />
            </>
          ) : null}
          <Tooltip content={panelMaximized ? "Restore panel size" : "Maximize panel"}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={panelMaximized ? "Restore panel size" : "Maximize panel"}
              onClick={togglePanelMaximized}
            >
              {panelMaximized ? <Minimize2 /> : <Maximize2 />}
            </Button>
          </Tooltip>
          <Tooltip content="Close panel" shortcut="Ctrl+J">
            <Button variant="ghost" size="icon-sm" data-testid="close-bottom-panel-btn" aria-label="Close bottom panel" onClick={() => setPanelOpen(false)}>
              <X />
            </Button>
          </Tooltip>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {/* Terminal stays mounted (hidden) so PTY sessions survive tab switches. */}
        <div className={cn("h-full", panelTab !== "terminal" && "hidden")}>
          <Suspense fallback={<div className="p-3 text-xs text-fg-subtle">Loading terminal…</div>}>
            <PanelActionsSlotContext.Provider value={panelTab === "terminal" ? terminalActionsSlot : null}>
              <TerminalContainer workspaceId={workspaceId} />
            </PanelActionsSlotContext.Provider>
          </Suspense>
        </div>
        {panelTab === "problems" ? (
          <div className="h-full overflow-auto">
            <ProblemsPanel />
          </div>
        ) : panelTab === "verification" ? (
          <div className="h-full overflow-auto">
            <VerificationStateView />
          </div>
        ) : panelTab === "timeline" ? (
          <div className="h-full overflow-auto p-2">
            {timeline.length === 0 ? (
              <EmptyState compact icon={<Bot />} title="No agent activity" description="Start an agent run to see its timeline here." />
            ) : (
              <TimelineList items={timeline} dense />
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
