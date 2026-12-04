import * as React from "react";
import { useEffect } from "react";
import { Check, CircleCheck, Clock3, GitMerge, Zap } from "lucide-react";
import type { IpcEventPayload } from "@conflux/ipc";

type AgentEventPayload = IpcEventPayload<"agent:event">;
import { toast } from "../components/ui/toaster";
import { cn } from "../lib/cn";
import { useMotionStore } from "../motion/useMotionStore";
import { useAccountStore } from "../account/accountStore";
import { useAgentStore } from "../agent/agentStore";
import { useEditorStore } from "../editor/editorStore";
import { useTeamStore } from "./teamStore";
import { taskNumbers, firstName } from "./planModel";
import { basename, cap, describeChangeset, LIMITS } from "./teamModel";
import "./teamToasts.css";
import { ARRIVED_CHIP_MS, VERIFIED_LABEL_MS, arrivalText, nextInPlan, useTeamSignals, verifiedText, waitingText, wakeText, type CheckRan, type VerifyingSignal } from "./teamSignals";

/**
 * The website's team toasts (docs/plans/website-parity.md, "teamToasts"): waiting, wake,
 * verified and arrivals, each shown once per key, in the Phase 1 ToastCard style (a tone tile,
 * a bold title, a muted body, optional file chips and actions). All text comes from real
 * events and the team's state; teammate names, titles and paths are rendered as text.
 */
export type TeamToastTone = "info" | "success" | "warn" | "agent";

// Literal class names (Tailwind only generates classes it can read in the source).
const TONE: Record<TeamToastTone, { icon: typeof Check; className: string }> = {
  info: { icon: Clock3, className: "[--toast-tone:#e8a33d]" },
  success: { icon: CircleCheck, className: "[--toast-tone:#49b37c]" },
  warn: { icon: GitMerge, className: "[--toast-tone:#e06c75]" },
  agent: { icon: Zap, className: "[--toast-tone:#b180d7]" },
};

export interface TeamToastAction {
  label: string;
  onClick: () => void;
  testId?: string;
}

export interface TeamToast {
  key: string;
  tone: TeamToastTone;
  title: string;
  body: string;
  /** File chips (clicking one opens the file). */
  files?: Array<{ path: string; label: string }>;
  actions?: TeamToastAction[];
  /** Milliseconds; a toast with actions stays until dismissed or acted on. */
  duration?: number;
}

const shown = new Set<string>();

/** Shows a toast once per key (later calls with the same key do nothing). Returns whether it showed. */
export function showTeamToast(t: TeamToast): boolean {
  if (shown.has(t.key)) return false;
  shown.add(t.key);
  if (shown.size > 500) shown.delete(shown.values().next().value as string);
  const tone = TONE[t.tone];
  const Icon = tone.icon;
  toast(t.title, {
    id: t.key,
    className: `team-toast ${tone.className}`,
    icon: <Icon aria-hidden="true" />,
    description: <TeamToastBody toastId={t.key} body={t.body} files={t.files} actions={t.actions} />,
    duration: t.duration ?? (t.actions?.length ? 15_000 : 6_000),
  });
  return true;
}

/** For tests: forget which keys were shown. */
export function resetTeamToasts(): void {
  shown.clear();
}

function TeamToastBody({ toastId, body, files, actions }: { toastId: string; body: string; files?: TeamToast["files"] | undefined; actions?: TeamToastAction[] | undefined }): JSX.Element {
  const reduced = useMotionStore((s) => s.isReducedMotion);
  return (
    <span className="block" data-testid={`team-toast-${toastId.split(":")[0]}`}>
      <span className="block">{body}</span>
      {files?.length ? (
        <span className="mt-2 flex flex-wrap gap-1">
          {files.map((f, i) => (
            <button
              key={f.path}
              type="button"
              title={f.path}
              data-testid="toast-file-chip"
              onClick={() => void useEditorStore.getState().openFile(f.path)}
              className={cn(
                "inline-flex items-center gap-1 rounded-md border border-border bg-surface-raised px-1.5 py-0.5 font-mono text-[10.5px] text-fg outline-none hover:border-border-strong focus-visible:shadow-[var(--focus-ring)]",
                !reduced && "team-toast-chip",
              )}
              style={reduced ? undefined : { animationDelay: `${150 + i * 120}ms` }}
            >
              <Check className="size-2.5 text-success" aria-hidden="true" />
              {f.label}
            </button>
          ))}
        </span>
      ) : null}
      {actions?.length ? (
        <span className="mt-2 flex gap-1.5">
          {actions.map((a, i) => (
            <button
              key={a.label}
              type="button"
              data-testid={a.testId}
              onClick={() => {
                toast.dismiss(toastId);
                a.onClick();
              }}
              className={cn(
                "rounded-md px-2 py-0.5 text-[10.5px] font-medium outline-none focus-visible:shadow-[var(--focus-ring)]",
                i === 0 ? "bg-fg-strong text-surface-base hover:opacity-90" : "border border-border text-fg hover:bg-surface-hover",
              )}
            >
              {a.label}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}

// ------------------------------------------------------------------------------------- feed

/** The signed-in person's first name ("Maya"), for "Write tests · Maya". */
function myFirstName(): string {
  return firstName(useAccountStore.getState().state?.user?.display_name ?? "");
}

function agentName(agentId: string): string {
  return cap(useAgentStore.getState().agents.find((a) => a.agentId === agentId)?.name, LIMITS.name) || "Agent";
}

function numbers(): ReadonlyMap<string, number> {
  const { status, localWorkItems } = useTeamStore.getState();
  return status ? taskNumbers(status, localWorkItems) : new Map();
}

/** The shared task one of this device's agents is on now (from the team registry). */
function sharedTaskOf(localAgentId: string): string | null {
  const status = useTeamStore.getState().status;
  const agent = status?.agents.find((a) => a.this_device && a.local_agent_id === localAgentId);
  return agent?.current_task_id ?? null;
}

function taskTitle(taskId: string): string | null {
  const status = useTeamStore.getState().status;
  const t = [...(status?.tasks ?? []), ...(status?.ready_tasks ?? [])].find((x) => x.task_id === taskId);
  return t ? cap(t.title, LIMITS.title) || null : null;
}

/** One agent event into signals and toasts (exported for tests). */
export function handleTeamAgentEvent(payload: AgentEventPayload): void {
  const { agentId, runId, data } = payload;
  const signals = useTeamSignals.getState();
  switch (data.type) {
    case "agent.waiting": {
      const waitingForTaskIds = data.waitingForTaskIds ?? [];
      signals.setWaiting(agentId, { waitingForTaskIds, targetTaskIds: data.targetTaskIds ?? [], at: Date.now() });
      const text = waitingText(agentName(agentId), myFirstName(), waitingForTaskIds, numbers());
      showTeamToast({ key: `wait:${agentId}:${waitingForTaskIds.join(",")}`, tone: "info", ...text });
      break;
    }
    case "run.continued": {
      const waited = signals.waiting[agentId];
      signals.setWaiting(agentId, null);
      // Only a wake: keep working that had been waiting for blocked work.
      if (!waited) break;
      const text = wakeText(agentName(agentId), waited.waitingForTaskIds, { taskId: data.sharedTaskId, title: taskTitle(data.sharedTaskId) }, numbers(), data.wokeAfterMs);
      showTeamToast({ key: `wake:${runId}`, tone: "agent", ...text });
      break;
    }
    case "run.started": {
      const prev = signals.verifying[agentId];
      if (prev && prev.runId !== runId) signals.setVerifying(agentId, null);
      break;
    }
    case "verification.started": {
      const prev = signals.verifying[agentId];
      const base: VerifyingSignal = prev && prev.runId === runId ? prev : { runId, sharedTaskId: sharedTaskOf(agentId), checks: [] as CheckRan[], running: false };
      signals.setVerifying(agentId, { ...base, sharedTaskId: base.sharedTaskId ?? sharedTaskOf(agentId), running: true });
      break;
    }
    case "verification.completed": {
      const prev = signals.verifying[agentId];
      if (!prev || prev.runId !== runId) break;
      // Only checks that actually ran are ever named (`ran: false`: the project has no such check).
      const ran = data.ran !== false && !!data.taskType;
      const checks = ran ? [...prev.checks, { taskType: data.taskType!, passed: data.status === "passed", timedOut: data.status === "timed_out" }] : prev.checks;
      signals.setVerifying(agentId, { ...prev, checks, running: false });
      break;
    }
    case "run.completed": {
      const v = signals.verifying[agentId];
      if (!v || v.runId !== runId) break;
      signals.setVerifying(agentId, null);
      // The website's verified toast is about the team's plan: only for a shared task.
      if (!v.sharedTaskId) break;
      const nums = numbers();
      const status = useTeamStore.getState().status;
      const n = nums.get(v.sharedTaskId) ?? null;
      const next = status ? nextInPlan(status, nums, v.sharedTaskId) : null;
      const { tone, ...text } = verifiedText(v.checks, n, next);
      showTeamToast({ key: `verified:${runId}`, tone, ...text });
      if (tone === "success" && n !== null) {
        const label = `#${n} verified`;
        signals.setVerified(label);
        setTimeout(() => {
          if (useTeamSignals.getState().verified?.label === label) useTeamSignals.getState().setVerified(null);
        }, VERIFIED_LABEL_MS);
      }
      break;
    }
    case "team.changes": {
      if (data.direction !== "received") break;
      const author = changesetAuthor(data.changesetId);
      const conflicts = data.files.filter((f) => f.outcome === "conflict");
      if (conflicts.length > 0 && data.changesetId) {
        // Chapter 05: the conflict toast instead of the arrivals one (the applied files still get chips).
        noteArrivals(data.files, author, null);
        noteConflicts(data.changesetId, data.files, author.fromName);
        break;
      }
      noteArrivals(data.files, author, `arrived:${data.changesetId ?? runId}`);
      break;
    }
    default:
      break;
  }
}

/** Who shared a changeset, from the team's state (the owner of the agent that ran it). */
export function changesetAuthor(changesetId: string | null): { fromUserId: string | null; fromName: string; changesetId: string | null } {
  const cs = changesetId ? useTeamStore.getState().status?.changesets.find((c) => c.changeset_id === changesetId) : undefined;
  const owner = cs?.agent ? firstName(cap(cs.agent.owner_name, LIMITS.name)) : "";
  // Unknown here (not in the team's recent changesets): said plainly, never guessed.
  return { fromUserId: owner ? (cs?.agent?.owner_user_id ?? null) : null, fromName: owner || "a teammate", changesetId };
}

/**
 * Files that just reached this disk from a teammate: the Explorer chip ("↓ P" for about 3.2 s)
 * and the "n files arrived from X's machine" toast with the files (click one to open it).
 * Only `applied` and `merged` outcomes count. `key` null: the chips without the toast.
 */
export function noteArrivals(files: ReadonlyArray<{ path: string; outcome: string }>, from: { fromUserId: string | null; fromName: string; changesetId: string | null }, key: string | null): void {
  const arrived = files.filter((f) => f.outcome === "applied" || f.outcome === "merged");
  if (arrived.length === 0) return;
  const now = Date.now();
  const paths = arrived.map((f) => f.path.replace(/\\/g, "/"));
  useTeamSignals.getState().addArrivals(paths, from, now);
  for (const p of paths) setTimeout(() => useTeamSignals.getState().clearArrival(p, now), ARRIVED_CHIP_MS);
  // `null`: the chips only (the caller already told the person).
  if (key === null) return;
  const text = arrivalText(from.fromName, arrived);
  showTeamToast({
    key,
    tone: "success",
    ...text,
    files: paths.slice(0, 6).map((p) => ({ path: p, label: p.split("/").pop() ?? p })),
  });
}

/**
 * "client.ts was kept safe" / "Jonas's change overlaps your edit, so your file was not
 * overwritten. retry.ts was applied." with [Compare] and [Take theirs] (which asks in the
 * file's conflict card before writing anything).
 */
export function noteConflicts(changesetId: string, files: ReadonlyArray<{ path: string; outcome: string; reason?: string | null | undefined }>, fromName: string): void {
  const conflicts = files.filter((f) => f.outcome === "conflict");
  const first = conflicts[0];
  if (!first) return;
  const applied = files.filter((f) => f.outcome === "applied" || f.outcome === "merged").map((f) => basename(f.path));
  const name = basename(first.path);
  const who = fromName === "a teammate" ? "A teammate's" : `${fromName}'s`;
  const why =
    first.reason === "unsaved"
      ? `${who} change reached a file with your unsaved edits, so it was not written.`
      : first.reason === "claimed"
        ? "Another agent is editing it right now, so it was not overwritten."
        : `${who} change overlaps your edit, so your file was not overwritten.`;
  const more = conflicts.length > 1 ? ` ${conflicts.length - 1} more file${conflicts.length > 2 ? "s were" : " was"} kept safe too.` : "";
  const done = applied.length > 0 ? ` ${applied.slice(0, 3).join(", ")}${applied.length > 3 ? ` and ${applied.length - 3} more` : ""} ${applied.length === 1 ? "was" : "were"} applied.` : "";
  const path = first.path.replace(/\\/g, "/");
  showTeamToast({
    key: `conflict:${changesetId}`,
    tone: "warn",
    title: conflicts.length > 1 ? `${name} and ${conflicts.length - 1} more were kept safe` : `${name} was kept safe`,
    body: `${why}${more}${done}`,
    actions: [
      { label: "Compare", testId: "team-toast-compare", onClick: () => void openCompare(changesetId, path) },
      {
        label: "Take theirs",
        testId: "team-toast-take-theirs",
        onClick: () => {
          useTeamSignals.getState().setConflictFocus(`${changesetId}:${path}`);
          void useEditorStore.getState().openFile(path);
        },
      },
    ],
  });
}

/** Opens the Changes dialog comparing this checkout's file with theirs. */
async function openCompare(changesetId: string, path: string): Promise<void> {
  const find = () => useTeamStore.getState().status?.changesets.find((c) => c.changeset_id === changesetId);
  if (!find()) await useTeamStore.getState().refresh();
  const cs = find();
  if (!cs) {
    toast.error("These changes are no longer listed for the project.");
    return;
  }
  const me = useAccountStore.getState().state?.user?.id ?? null;
  const { useChangesDialogHost } = await import("./changesDialogHost");
  useChangesDialogHost.getState().open({ changeset: describeChangeset(cs, me), title: basename(path), compare: true, path });
}

/** Mount once while a workspace is open: this device's agent events feed the team toasts. */
export function useTeamToastFeed(): void {
  useEffect(() => {
    const off = window.conflux.events.onAgentEvent((payload) => {
      try {
        handleTeamAgentEvent(payload);
      } catch {
        // A toast must never break the agent panel.
      }
    });
    const offTeam = window.conflux.events.onTeamChanged((payload) => {
      try {
        handleTeamVerified(payload);
      } catch {
        // The status bar label must never break the workbench.
      }
    });
    return () => {
      off();
      offTeam();
    };
  }, []);
}

/**
 * A task of the linked project just completed and its run reported the checks it ran (G8): when
 * every one passed, the status bar says "✓ #n verified" for a few seconds, as on the website
 * (a teammate's task too, chapter 04). Failed or unreported checks say nothing.
 */
export function handleTeamVerified(payload: { projectId: string; verified?: undefined | ReadonlyArray<{ taskId: string; checks: ReadonlyArray<{ passed: boolean }> }> }): void {
  const { projectId } = useTeamStore.getState();
  if (!payload.verified || payload.projectId !== projectId) return;
  const nums = numbers();
  for (const v of payload.verified) {
    const n = nums.get(v.taskId);
    if (n === undefined || v.checks.length === 0 || !v.checks.every((c) => c.passed)) continue;
    const label = `#${n} verified`;
    useTeamSignals.getState().setVerified(label);
    setTimeout(() => {
      if (useTeamSignals.getState().verified?.label === label) useTeamSignals.getState().setVerified(null);
    }, VERIFIED_LABEL_MS);
  }
}
