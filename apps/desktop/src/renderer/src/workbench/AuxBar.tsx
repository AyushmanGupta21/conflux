import * as React from "react";
import { useEffect, useRef } from "react";
import type { PanelImperativeHandle } from "react-resizable-panels";
import { cn } from "../lib/cn";
import { AgentView } from "../agent/AgentView";
import { TeamPanel } from "../team/TeamPanel";
import { watchPlanSignals } from "../team/planStore";
import { useAccountStore } from "../account/accountStore";
import { useLinkedProjectId } from "../shared/presence";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useWorkbenchStore, type AuxView } from "./workbenchStore";

/** The aux bar's width for the Team panel, as on the website (262 px, 290 px on wide windows). */
export const AUX_TEAM_WIDTH = 262;
export const AUX_TEAM_WIDTH_XL = 290;
/** The Agent panel's default width. */
export const AUX_AGENT_WIDTH = 380;
/** Below this the Agent panel's composer gets cramped. */
export const AUX_AGENT_MIN = 300;
export const AUX_TEAM_MIN = 240;

const TABS: Array<{ id: AuxView; label: string }> = [
  { id: "team", label: "Team" },
  { id: "agent", label: "Agents" },
];

/**
 * The tab the aux bar shows: the person's choice, else Team when this folder is linked to a
 * shared project (the plan and who works on it, as on the website) and Agents otherwise.
 */
export function useAuxView(): AuxView {
  return useAuxState().view;
}

/**
 * The aux bar's tab, and whether its tabs show: they do once there is a team to show (signed in,
 * folder linked) or the person asked for the Team tab; before that the bar is the Agent panel
 * as it always was.
 */
export function useAuxState(): { view: AuxView; tabs: boolean } {
  const chosen = useWorkbenchStore((s) => s.auxView);
  const linked = useLinkedProjectId();
  const signedIn = useAccountStore((s) => s.state?.status === "signed_in");
  const team = signedIn && linked !== null;
  return { view: chosen ?? (team ? "team" : "agent"), tabs: team || chosen === "team" };
}

/** The width the aux bar should take for `view` in a window `windowWidth` wide. */
export function auxWidthFor(view: AuxView, windowWidth: number): number {
  return view === "team" ? (windowWidth >= 1280 ? AUX_TEAM_WIDTH_XL : AUX_TEAM_WIDTH) : AUX_AGENT_WIDTH;
}

/**
 * Switching tabs resizes the bar only when its width does not suit the new tab: the Team panel
 * is narrow (as on the website), the Agent panel needs room for its composer. A width the person
 * chose that suits both is kept.
 */
export function useAuxPanelSizing(panelRef: React.RefObject<PanelImperativeHandle | null>, view: AuxView, open: boolean): void {
  const last = useRef<AuxView | null>(null);
  useEffect(() => {
    if (!open) return;
    const previous = last.current;
    last.current = view;
    if (previous === null || previous === view) return;
    const panel = panelRef.current;
    if (!panel) return;
    const width = panel.getSize().inPixels;
    const fits = view === "team" ? width >= AUX_TEAM_MIN && width <= AUX_TEAM_WIDTH_XL + 60 : width >= AUX_AGENT_MIN;
    if (!fits) panel.resize(auxWidthFor(view, window.innerWidth));
  }, [panelRef, view, open]);
}

/** A tab chosen from the keyboard: the tab strip of the panel that opens takes the focus. */
let focusTabOnMount: AuxView | null = null;

/** The aux bar's tabs (WAI-ARIA tabs: one tab stop, arrow keys move between them). */
export function AuxTabs({ view }: { view: AuxView }): JSX.Element {
  const setAuxView = useWorkbenchStore((s) => s.setAuxView);
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  // Each panel draws the tabs in its own header, so switching mounts a new strip.
  useEffect(() => {
    if (focusTabOnMount !== view) return;
    focusTabOnMount = null;
    refs.current[view]?.focus();
  }, [view]);
  const go = (index: number): void => {
    const tab = TABS[(index + TABS.length) % TABS.length]!;
    focusTabOnMount = tab.id;
    setAuxView(tab.id);
  };
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const index = TABS.findIndex((t) => t.id === view);
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      go(index + (event.key === "ArrowRight" ? 1 : -1));
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      go(event.key === "Home" ? 0 : TABS.length - 1);
    }
  };
  return (
    <div role="tablist" aria-label="Right panel" className="flex h-full items-stretch gap-3" onKeyDown={onKeyDown} data-testid="aux-tabs">
      {TABS.map((t) => {
        const active = t.id === view;
        return (
          <button
            key={t.id}
            ref={(el) => {
              refs.current[t.id] = el;
            }}
            type="button"
            role="tab"
            id={`aux-tab-${t.id}`}
            aria-selected={active}
            aria-controls={`aux-panel-${t.id}`}
            tabIndex={active ? 0 : -1}
            data-testid={`aux-tab-${t.id}`}
            onClick={() => setAuxView(t.id)}
            className={cn(
              "relative flex items-center px-0.5 text-[10.5px] font-semibold uppercase tracking-[0.12em] transition-colors outline-none",
              "focus-visible:rounded-sm focus-visible:shadow-[var(--focus-ring)]",
              active ? "text-fg-strong" : "text-fg-subtle hover:text-fg",
            )}
          >
            {t.label}
            <span aria-hidden="true" className={cn("absolute inset-x-0 bottom-0 h-px bg-fg-strong transition-opacity", active ? "opacity-100" : "opacity-0")} />
          </button>
        );
      })}
    </div>
  );
}

/**
 * The auxiliary (right) bar: the Team panel (PLAN and TEAM, as on the website) and the Agent
 * panel, as tabs. The Agent panel stays mounted while hidden so a half-written task and its
 * scroll position survive a look at the plan; the Team panel is mounted only while shown.
 */
export function AuxBar(): JSX.Element {
  const { view, tabs: showTabs } = useAuxState();
  useEffect(() => watchPlanSignals(), []);
  const tabs = showTabs ? <AuxTabs view={view} /> : undefined;
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="aux-bar" data-view={view}>
      <div role={tabs ? "tabpanel" : undefined} id="aux-panel-team" aria-labelledby={tabs ? "aux-tab-team" : undefined} hidden={view !== "team"} className="h-full min-h-0">
        {view === "team" ? (
          <ErrorBoundary region="Team panel">
            <TeamPanel tabs={tabs} />
          </ErrorBoundary>
        ) : null}
      </div>
      <div role={tabs ? "tabpanel" : undefined} id="aux-panel-agent" aria-labelledby={tabs ? "aux-tab-agent" : undefined} hidden={view !== "agent"} className="h-full min-h-0">
        <ErrorBoundary region="Agent panel">
          <AgentView tabs={view === "agent" ? tabs : undefined} />
        </ErrorBoundary>
      </div>
    </div>
  );
}
