import * as React from "react";
import { useState } from "react";
import { MessageSquareText, Wrench, FileDiff, FlaskConical, CircleDot, ChevronRight, ShieldAlert, CheckCircle2, XCircle, Loader2, UserRound, Clock } from "lucide-react";
import { cn } from "../lib/cn";
import type { AgentTimelineItem } from "./agentStore";

/** One muted glyph per event type; color is reserved for meaning (failure, success, approval). */
const TYPE_SPEC: Record<AgentTimelineItem["type"], { label: string; icon: React.ElementType }> = {
  user_task: { label: "You", icon: UserRound },
  thought: { label: "Thought", icon: MessageSquareText },
  tool_call: { label: "Tool", icon: Wrench },
  file_change: { label: "Change", icon: FileDiff },
  verification: { label: "Verification", icon: FlaskConical },
  run_status: { label: "Run", icon: CircleDot },
};

export function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function pretty(value: unknown, max = 600): string {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Agent activity timeline (docs/ui-ux.md §112, §116-§118): one row per event with a
 * type glyph, title, time, and expandable input/output. The bottom "Timeline" tab's event
 * log; the agent panel reads the same items as a conversation (`Conversation.tsx`), whose
 * row details reuse `EventDetails`.
 */
export function TimelineList({ items, className, dense = false }: { items: AgentTimelineItem[]; className?: string; dense?: boolean }): JSX.Element {
  return (
    <ol className={cn("flex flex-col", dense ? "gap-0" : "gap-px", className)} aria-label="Agent activity timeline">
      {items.map((item) => (
        item.type === "user_task" ? <UserTaskRow key={item.id} item={item} /> : <TimelineRow key={item.id} item={item} dense={dense} />
      ))}
    </ol>
  );
}

/** What the person asked the session: a quiet message block that starts each turn of the chat. */
function UserTaskRow({ item }: { item: AgentTimelineItem }): JSX.Element {
  return (
    <li className="timeline-item animate-list-item mt-2 first:mt-0" data-type="user_task" data-testid="agent-user-task">
      <div className="mx-1 flex items-start gap-1.5 rounded-md border border-border-subtle bg-surface-sunken px-2 py-1.5">
        <UserRound className="mt-[3px] size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="sr-only-a11y">You asked:</span>
            <span className="min-w-0 whitespace-pre-wrap wrap-break-word text-[13px] text-fg">{item.title}</span>
            <span className="ml-auto shrink-0 self-start pl-2 text-[11px] text-fg-subtle tabular-nums">{formatTime(item.timestamp)}</span>
          </div>
          {item.detail ? <p className="whitespace-pre-wrap wrap-break-word text-[12px] text-fg-muted">{item.detail}</p> : null}
        </div>
      </div>
    </li>
  );
}

function TimelineRow({ item, dense }: { item: AgentTimelineItem; dense: boolean }): JSX.Element {
  const spec = TYPE_SPEC[item.type] ?? TYPE_SPEC.run_status;
  const Icon = spec.icon;
  const hasDetails = item.input !== undefined || item.output !== undefined || !!item.error;
  const [open, setOpen] = useState(false);

  const statusGlyph =
    item.status === "running" ? (
      <Loader2 className="size-3 animate-spin-slow text-live" aria-label="running" />
    ) : item.status === "completed" || item.status === "approved" ? (
      <CheckCircle2 className="size-3 text-success" aria-label={item.status} />
    ) : item.status === "failed" || item.status === "rejected" ? (
      <XCircle className="size-3 text-danger" aria-label={item.status} />
    ) : item.status === "timed_out" ? (
      <Clock className="size-3 text-warn" aria-label="timed out" />
    ) : item.requiresApproval && item.status === "pending" ? (
      <ShieldAlert className="size-3 text-warn animate-pulse-soft" aria-label="awaiting approval" />
    ) : null;

  const failed = !!item.error || item.status === "failed" || item.status === "rejected";

  return (
    <li
      className="timeline-item animate-list-item group relative rounded-sm transition-ui hover:bg-surface-hover"
      data-type={item.type}
      data-failed={failed ? "true" : undefined}
    >
      <div className={cn("flex items-start gap-1.5 px-2", dense ? "py-0.5" : "py-1")}>
        <Icon className={cn("mt-[3px] size-3.5 shrink-0", failed ? "text-danger" : "text-fg-subtle")} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-[13px] text-fg">{item.title}</span>
            {item.toolName ? <code className="shrink-0 font-mono text-[12px] text-fg-muted">{item.toolName}</code> : null}
            {statusGlyph}
            <span className="ml-auto shrink-0 pl-2 text-[11px] text-fg-subtle tabular-nums">{formatTime(item.timestamp)}</span>
          </div>
          {item.detail ? <p className="whitespace-pre-wrap text-[12px] text-fg-muted">{item.detail}</p> : null}
          {item.error ? <p className="text-[12px] text-danger">{item.error}</p> : null}
          {hasDetails ? (
            <button
              type="button"
              onClick={() => setOpen((v) => !v)}
              aria-expanded={open}
              className="mt-0.5 inline-flex items-center gap-1 rounded-sm text-[12px] text-fg-muted outline-none hover:text-fg focus-visible:shadow-[var(--focus-ring)]"
            >
              <ChevronRight className={cn("size-3 transition-transform duration-[var(--duration-micro)]", open && "rotate-90")} aria-hidden="true" />
              {open ? "Hide" : "Show"} details
            </button>
          ) : null}
          {open ? <EventDetails item={item} className="mt-1" /> : null}
        </div>
      </div>
    </li>
  );
}

/** An event's input and result, as the event log shows them (also the conversation's "Details"). */
export function EventDetails({ item, className }: { item: AgentTimelineItem; className?: string }): JSX.Element | null {
  if (item.input === undefined && item.output === undefined) return null;
  return (
    <div className={cn("flex flex-col gap-1", className)}>
      {item.input !== undefined ? (
        <pre className="max-h-48 overflow-auto rounded-sm border border-border-subtle bg-surface-sunken p-2 font-mono text-2xs text-fg-muted">
          <span className="block pb-1 font-sans text-fg-subtle">Input</span>
          {pretty(item.input)}
        </pre>
      ) : null}
      {item.output !== undefined ? (
        <pre className="max-h-48 overflow-auto rounded-sm border border-border-subtle bg-surface-sunken p-2 font-mono text-2xs text-fg-muted">
          <span className="block pb-1 font-sans text-fg-subtle">Result</span>
          {pretty(item.output)}
        </pre>
      ) : null}
    </div>
  );
}
