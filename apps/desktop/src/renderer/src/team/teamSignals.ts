import { create } from "zustand";
import type { TeamStatus } from "@conflux/ipc";

/**
 * Short-lived team facts for the website's toasts and file chips (docs/plans/website-parity.md,
 * "teamSignals"). Fed by this device's agent events (`agent.waiting`, `run.continued`,
 * `verification.*`, `run.completed`, `team.changes`) and by a person's applies. Nothing here is
 * sent anywhere; names and paths are teammate text, rendered as text only.
 *
 * The text helpers are pure: every number they print was measured or comes from the team's
 * state (task numbers, check names that ran); nothing is estimated.
 */

/** How long an arrived file keeps its "↓ P" chip in the Explorer (the website: about 3.2 s). */
export const ARRIVED_CHIP_MS = 3_200;
/** How long the status bar says "#n verified" (the website: a few seconds). */
export const VERIFIED_LABEL_MS = 4_000;

export interface Arrival {
  fromUserId: string | null;
  fromName: string;
  changesetId: string | null;
  at: number;
}

export interface WaitingSignal {
  waitingForTaskIds: string[];
  targetTaskIds: string[];
  at: number;
}

export interface CheckRan {
  taskType: string;
  passed: boolean;
  /** Ran out of time: no verdict on the code. */
  timedOut?: boolean;
}

/** One local run's verification: the shared task it is for and the checks that actually ran. */
export interface VerifyingSignal {
  runId: string;
  sharedTaskId: string | null;
  checks: CheckRan[];
  /** A check is running now. */
  running: boolean;
}

interface TeamSignalsState {
  /** Project-relative path → the teammate whose changes just reached this disk. */
  arrivals: Record<string, Arrival>;
  /** Local agent id → what it waits on (the latest `agent.waiting`). */
  waiting: Record<string, WaitingSignal>;
  /** Local agent id → its run's verification. */
  verifying: Record<string, VerifyingSignal>;
  /** "changesetId:path" of a conflict whose card should ask to take theirs (the toast's button). */
  conflictFocus: string | null;
  setConflictFocus: (key: string | null) => void;
  /** "#3 verified" for a few seconds after a shared task's checks passed (the status bar). */
  verified: { label: string; at: number } | null;
  setVerified: (label: string | null) => void;
  addArrivals: (paths: readonly string[], from: Omit<Arrival, "at">, now?: number) => void;
  clearArrival: (path: string, at: number) => void;
  setWaiting: (agentId: string, signal: WaitingSignal | null) => void;
  setVerifying: (agentId: string, signal: VerifyingSignal | null) => void;
  reset: () => void;
}

export const useTeamSignals = create<TeamSignalsState>((set) => ({
  arrivals: {},
  waiting: {},
  verifying: {},
  conflictFocus: null,
  setConflictFocus: (key) => set({ conflictFocus: key }),
  verified: null,
  setVerified: (label) => set({ verified: label ? { label, at: Date.now() } : null }),
  addArrivals: (paths, from, now = Date.now()) =>
    set((s) => {
      const arrivals = { ...s.arrivals };
      for (const p of paths) arrivals[p.replace(/\\/g, "/")] = { ...from, at: now };
      return { arrivals };
    }),
  clearArrival: (path, at) =>
    set((s) => {
      if (s.arrivals[path]?.at !== at) return {};
      const arrivals = { ...s.arrivals };
      delete arrivals[path];
      return { arrivals };
    }),
  setWaiting: (agentId, signal) =>
    set((s) => {
      const waiting = { ...s.waiting };
      if (signal) waiting[agentId] = signal;
      else delete waiting[agentId];
      return { waiting };
    }),
  setVerifying: (agentId, signal) =>
    set((s) => {
      const verifying = { ...s.verifying };
      if (signal) verifying[agentId] = signal;
      else delete verifying[agentId];
      return { verifying };
    }),
  reset: () => set({ arrivals: {}, waiting: {}, verifying: {}, conflictFocus: null, verified: null }),
}));

// ------------------------------------------------------------------------------------- text

/** "#1", "#1 and #2", "#1, #2 and #4"; ids without a number are left out (null when none has one). */
export function numbersText(ids: readonly string[], numbers: ReadonlyMap<string, number>): string | null {
  const ns = [...new Set(ids.map((id) => numbers.get(id)).filter((n): n is number => n !== undefined))].sort((a, b) => a - b).map((n) => `#${n}`);
  if (ns.length === 0) return null;
  if (ns.length === 1) return ns[0]!;
  return `${ns.slice(0, -1).join(", ")} and ${ns[ns.length - 1]}`;
}

/** "0.6 s", "12 s" (measured milliseconds, never rounded up to look faster). */
export function secondsText(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  return s < 10 ? `${s.toFixed(1)} s` : `${Math.round(s)} s`;
}

export interface ToastText {
  title: string;
  body: string;
}

/** "Write tests · Maya is waiting on #1" / "It wakes up by itself when #1 is done." */
export function waitingText(agentName: string, ownerName: string, waitingForTaskIds: readonly string[], numbers: ReadonlyMap<string, number>): ToastText {
  const on = numbersText(waitingForTaskIds, numbers);
  const who = ownerName ? `${agentName} · ${ownerName}` : agentName;
  return on
    ? { title: `${who} is waiting on ${on}`, body: `It wakes up by itself when ${on} ${waitingForTaskIds.length > 1 ? "are" : "is"} done.` }
    : { title: `${who} is waiting`, body: "It wakes up by itself when the work it waits on is done." };
}

/**
 * "#1 is done · Write tests woke up" / "Picked up 0.6 s after #1 landed here." The latency only
 * when it was measured (`wokeAfterMs`); otherwise what it took.
 */
export function wakeText(agentName: string, waitedOn: readonly string[], took: { taskId: string; title: string | null }, numbers: ReadonlyMap<string, number>, wokeAfterMs?: number): ToastText {
  const on = numbersText(waitedOn, numbers);
  const n = numbers.get(took.taskId);
  const title = on ? `${on} ${waitedOn.length > 1 ? "are" : "is"} done · ${agentName} woke up` : `${agentName} woke up`;
  if (wokeAfterMs !== undefined && on) return { title, body: `Picked up ${secondsText(wokeAfterMs)} after ${on} landed here.` };
  if (wokeAfterMs !== undefined) return { title, body: `Picked up ${secondsText(wokeAfterMs)} after the work it waited on landed here.` };
  const what = n !== undefined ? `#${n}${took.title ? ` ${took.title}` : ""}` : (took.title ?? "the next task");
  return { title, body: `It took ${what}.` };
}

const CHECK_NAME: Record<string, string> = { typecheck: "typecheck", test: "tests", lint: "lint", build: "build" };

/**
 * The verified toast, naming exactly the checks that ran: "Verified: typecheck, tests" /
 * "#3 is done. The plan moves on to #4." A failed check says so; no check at all says that too.
 */
export function verifiedText(checks: readonly CheckRan[], n: number | null, nextN: number | null): ToastText & { tone: "success" | "warn" | "info" } {
  const task = n !== null ? `#${n}` : "The task";
  const names = checks.map((c) => CHECK_NAME[c.taskType] ?? c.taskType);
  const failed = checks.filter((c) => !c.passed && !c.timedOut).map((c) => CHECK_NAME[c.taskType] ?? c.taskType);
  const timedOut = checks.filter((c) => !c.passed && c.timedOut).map((c) => CHECK_NAME[c.taskType] ?? c.taskType);
  const moves = nextN !== null ? ` The plan moves on to #${nextN}.` : "";
  if (failed.length > 0) return { tone: "warn", title: `Checks failed: ${failed.join(", ")}`, body: `${task} finished, but its checks did not pass.` };
  if (timedOut.length > 0)
    return { tone: "info", title: `Checks timed out: ${timedOut.join(", ")}`, body: `${task} finished, but its checks ran out of time on this machine. That says nothing about the code.${moves}` };
  if (names.length === 0) return { tone: "info", title: `${task} is done`, body: `No checks ran: the project has no typecheck or test script.${moves}` };
  return { tone: "success", title: `Verified: ${names.join(", ")}`, body: `${task} is done.${moves}` };
}

/** The next open task of the same plan group after `taskId` finished (lowest number), if any. */
export function nextInPlan(status: Pick<TeamStatus, "tasks" | "ready_tasks">, numbers: ReadonlyMap<string, number>, taskId: string): number | null {
  const all = new Map<string, TeamStatus["tasks"][number]>();
  for (const t of [...(status.tasks ?? []), ...status.ready_tasks]) if (!all.has(t.task_id)) all.set(t.task_id, t);
  const parent = all.get(taskId)?.parent_task_id ?? null;
  let best: number | null = null;
  for (const t of all.values()) {
    if (t.task_id === taskId || (t.parent_task_id ?? null) !== parent || t.status === "done" || t.status === "cancelled") continue;
    const n = numbers.get(t.task_id);
    if (n !== undefined && (best === null || n < best)) best = n;
  }
  return best;
}

/** "3 files arrived from Priya's machine" / honest wording for merged or plain applies. */
export function arrivalText(fromName: string, files: ReadonlyArray<{ outcome: string }>): ToastText {
  const n = files.length;
  const merged = files.some((f) => f.outcome === "merged");
  const who = fromName.trim() || "a teammate";
  const machine = /s$/i.test(who) ? `${who}' machine` : `${who}'s machine`;
  return {
    title: `${n} file${n === 1 ? "" : "s"} arrived from ${machine}`,
    body: merged ? "Applied with a 3-way merge. Your own edits were kept." : "Applied cleanly. None of these files had changes of yours.",
  };
}
