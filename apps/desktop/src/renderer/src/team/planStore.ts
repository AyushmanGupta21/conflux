import { create } from "zustand";
import type { TeamStatus } from "@conflux/ipc";
import { useTeamStore } from "./teamStore";
import { diffPlanSnapshots, NO_SIGNALS, PICKUP_WINDOW_MS, type PlanSignals } from "./planModel";

/**
 * Plan panel state that is not on the server:
 *  - the work item chosen in the PLAN switcher, remembered per project (localStorage);
 *  - "picked up next" signals (G10) from comparing consecutive `team:getStatus` snapshots.
 */
interface PlanStore {
  /** Project id → the work item shown in the PLAN. */
  selected: Record<string, string>;
  signals: PlanSignals;
  /** "New work item" asked for from outside the panel (the Team menu); the panel opens it. */
  newWorkRequested: boolean;
  select: (projectId: string, workTaskId: string) => void;
  requestNewWork: (requested: boolean) => void;
}

const STORAGE_KEY = "conflux.plan.selected.v1";
/** At most this many projects are remembered (the oldest are dropped). */
const MAX_REMEMBERED = 50;
const ID = /^[A-Za-z0-9_:-]{1,80}$/;

function readSelected(): Record<string, string> {
  if (typeof window === "undefined" || !window.localStorage) return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((e): e is [string, string] => ID.test(e[0]) && typeof e[1] === "string" && ID.test(e[1])));
  } catch {
    return {};
  }
}

function writeSelected(selected: Record<string, string>): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(selected));
  } catch {
    // Best effort.
  }
}

export const usePlanStore = create<PlanStore>((set, get) => ({
  selected: readSelected(),
  signals: NO_SIGNALS,
  newWorkRequested: false,
  requestNewWork: (requested) => set({ newWorkRequested: requested }),
  select: (projectId, workTaskId) => {
    if (!ID.test(projectId) || !ID.test(workTaskId)) return;
    const rest = Object.entries(get().selected).filter(([p]) => p !== projectId);
    const selected = Object.fromEntries([...rest.slice(-(MAX_REMEMBERED - 1)), [projectId, workTaskId]]);
    set({ selected });
    writeSelected(selected);
  },
}));

let started = 0;
let stop: (() => void) | null = null;
/** How soon the team is fetched again after a snapshot shows an agent done and picking next. */
export const FOLLOW_UP_MS = 1_500;
let followUp: ReturnType<typeof setTimeout> | null = null;

/**
 * Fetches the team again in `FOLLOW_UP_MS`, and again after that while an agent is still "done,
 * picking next" (a fetch that failed or showed no change is retried, within the 10 s window).
 */
function lookAgain(clock: () => number): void {
  if (followUp !== null) return;
  followUp = setTimeout(() => {
    void useTeamStore
      .getState()
      .refresh()
      .finally(() => {
        followUp = null;
        const now = clock();
        if (stop && Object.values(usePlanStore.getState().signals.justDone).some((d) => now - d.at <= PICKUP_WINDOW_MS)) lookAgain(clock);
      });
  }, FOLLOW_UP_MS);
}

/**
 * Watches the team snapshots for "picked up next" (G10). Reference counted: call from every
 * surface that shows the plan; the returned function stops watching when the last one leaves.
 */
export function watchPlanSignals(clock: () => number = Date.now): () => void {
  started += 1;
  if (!stop) {
    let last: { projectId: string | null; status: TeamStatus | null; at: number } = { projectId: useTeamStore.getState().projectId, status: useTeamStore.getState().status, at: clock() };
    stop = useTeamStore.subscribe((state) => {
      if (state.projectId !== last.projectId) {
        last = { projectId: state.projectId, status: state.status, at: clock() };
        usePlanStore.setState({ signals: NO_SIGNALS });
        return;
      }
      if (!state.status || state.status === last.status) return;
      const now = clock();
      if (last.status) {
        const signals = diffPlanSnapshots(last.status, state.status, now - last.at, now, usePlanStore.getState().signals);
        usePlanStore.setState({ signals });
        // An agent just finished and has no task yet: look again shortly, so its pick-up (about a
        // second later, with keep working) is seen in a snapshot within the window (G10), even
        // when the live event that would refresh the team is late or missed.
        if (Object.keys(signals.justDone).length > 0) lookAgain(clock);
      }
      last = { projectId: state.projectId, status: state.status, at: now };
    });
  }
  return () => {
    started -= 1;
    if (started <= 0 && stop) {
      started = 0;
      stop();
      stop = null;
      if (followUp !== null) clearTimeout(followUp);
      followUp = null;
    }
  };
}
