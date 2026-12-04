import * as React from "react";
import { memo, useCallback, useMemo, useState } from "react";
import {
  AlertTriangle,
  Asterisk,
  ChevronRight,
  Cpu,
  GitMerge,
  Hourglass,
  Info,
  ListTree,
  Loader2,
  MessageSquare,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Target,
  XCircle,
} from "lucide-react";
import { cn } from "../lib/cn";
import { initialsOf } from "../components/ui/avatar";
import { toast } from "../components/ui/toaster";
import { useEditorStore } from "../editor/editorStore";
import { parseMarkdown, type HrefKind } from "../editor/preview/markdown";
import { MarkdownView } from "../editor/preview/MarkdownView";
import type { AgentTimelineItem } from "./agentStore";
import { EventDetails, formatTime } from "./TimelineList";
import { groupConversation, rowItems, type ConversationRow } from "./conversationModel";

/** A person in the conversation: their name and their stable hue (`.remote-hue-N`). */
export interface ConversationPerson {
  name: string;
  hue: number;
}

/** "11:37" for the row; the full time with seconds is on hover. */
function Clock({ ts, prefix }: { ts: number; prefix?: string | undefined }): JSX.Element {
  const date = new Date(ts);
  return (
    <time
      className="meta-mono shrink-0"
      dateTime={date.toISOString()}
      title={`${prefix ? `${prefix} ` : ""}${formatTime(ts)}`}
    >
      {date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
    </time>
  );
}

/**
 * The agent session as a conversation (design plan phase C): prompt cards in the author's
 * colour, compact tool rows that expand to their details, one dim line per piece of reasoning,
 * the answer in Markdown, and quiet separators where runs end. Built from the same timeline
 * items as the event log (`TimelineList`), and every item stays reachable in some row.
 */
export function ConversationList({
  items,
  running,
  me,
  agentName,
}: {
  items: AgentTimelineItem[];
  running: boolean;
  me: ConversationPerson;
  agentName: string;
}): JSX.Element {
  const rows = useMemo(() => groupConversation(items, running), [items, running]);
  return (
    <ol className="flex flex-col gap-0.5" aria-label="Agent activity timeline" data-testid="agent-conversation">
      {rows.map((row) => (
        <Row key={row.key} row={row} me={me} agentName={agentName} />
      ))}
    </ol>
  );
}

interface RowProps {
  row: ConversationRow;
  me: ConversationPerson;
  agentName: string;
}

/** Rows are rebuilt on every event; a row re-renders only when the items behind it changed. */
function sameRow(a: RowProps, b: RowProps): boolean {
  if (a.me !== b.me || a.agentName !== b.agentName) return false;
  const x = a.row;
  const y = b.row;
  if (x.kind !== y.kind || x.key !== y.key) return false;
  if (x.kind === "reasoning" && y.kind === "reasoning" && x.live !== y.live) return false;
  if ("item" in x && "item" in y && x.item !== y.item) return false;
  const xi = rowItems(x);
  const yi = rowItems(y);
  return xi.length === yi.length && xi.every((item, i) => item === yi[i]);
}

const Row = memo(function Row({ row, me, agentName }: RowProps): JSX.Element {
  switch (row.kind) {
    case "prompt":
      return <PromptCard row={row} person={me} />;
    case "steer":
      return <PromptCard row={row} person={me} />;
    case "reasoning":
      return <ReasoningRow row={row} />;
    case "answer":
      return <AnswerBlock row={row} agentName={agentName} />;
    case "end":
      return <EndSeparator row={row} />;
    case "notice":
      return <NoticeRow item={row.item} />;
    default:
      return <ActivityRow row={row} />;
  }
}, sameRow);

/** A person's initials on a tint of their hue (readable in both themes). */
function PersonAvatar({ person }: { person: ConversationPerson }): JSX.Element {
  return (
    <span
      aria-hidden="true"
      className="flex size-[18px] shrink-0 items-center justify-center rounded-pill bg-[color-mix(in_srgb,var(--remote-color)_24%,transparent)] text-[9px] font-semibold person-ink"
    >
      {initialsOf(person.name)}
    </span>
  );
}

/** What the person asked (or the redirect they sent): a card with their colour bar. */
function PromptCard({ row, person }: { row: Extract<ConversationRow, { kind: "prompt" | "steer" }>; person: ConversationPerson }): JSX.Element {
  const { item } = row;
  const steer = row.kind === "steer";
  const text = steer ? (item.detail ?? "") : item.title;
  const label = steer ? "steered" : "asked";
  return (
    <li
      className={cn("timeline-item animate-list-item mt-2 first:mt-0", `remote-hue-${person.hue}`)}
      data-type={item.type}
      data-testid={steer ? "agent-user-redirect" : "agent-user-task"}
    >
      <div className="mx-1 rounded-md border border-border-subtle border-l-2 border-l-[var(--remote-color)] bg-surface-sunken px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <PersonAvatar person={person} />
          <span className="min-w-0 truncate text-[12px] font-medium person-ink">{person.name}</span>
          <span className="shrink-0 text-[12px] text-fg-subtle">{label}</span>
          <span className="ml-auto pl-2">
            <Clock ts={item.timestamp} prefix={row.kind === "prompt" && row.started ? `Run started ${formatTime(row.started.timestamp)} · asked` : undefined} />
          </span>
        </div>
        <p className="mt-1 whitespace-pre-wrap wrap-break-word text-[13px] text-fg">
          <span className="sr-only-a11y">{`${person.name} ${label}: `}</span>
          {text}
        </p>
        {!steer && item.detail ? <p className="mt-0.5 whitespace-pre-wrap wrap-break-word text-[12px] text-fg-muted">{item.detail}</p> : null}
      </div>
    </li>
  );
}

/** One dim italic line of the model's reasoning; click or Enter shows all of it. */
function ReasoningRow({ row }: { row: Extract<ConversationRow, { kind: "reasoning" }> }): JSX.Element {
  const [open, setOpen] = useState(false);
  const text = (row.item.detail ?? "").trim();
  return (
    <li className="timeline-item animate-list-item" data-type="thought" data-live={row.live ? "true" : undefined}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-start gap-1.5 rounded-sm px-2 py-0.5 text-left outline-none hover:bg-surface-hover focus-visible:shadow-[var(--focus-ring)]"
      >
        <Asterisk className={cn("mt-[3px] size-3 shrink-0 text-fg-subtle", row.live && "animate-pulse-soft")} aria-hidden="true" />
        <span className="sr-only-a11y">Agent reasoning: </span>
        <span className={cn("min-w-0 flex-1 text-[12px] italic text-fg-subtle", open ? "whitespace-pre-wrap wrap-break-word" : "truncate")}>
          {text || "Thinking…"}
        </span>
        <span className="pl-2">
          <Clock ts={row.item.timestamp} />
        </span>
      </button>
    </li>
  );
}

function DisclosureChevron({ open }: { open: boolean }): JSX.Element {
  return (
    <ChevronRight
      className={cn(
        "mt-[3px] size-3 shrink-0 text-fg-subtle opacity-0 transition-transform duration-[var(--duration-micro)] group-hover/row:opacity-100 group-focus-visible/row:opacity-100",
        open && "rotate-90 opacity-100",
      )}
      aria-hidden="true"
    />
  );
}

function StatusGlyph({ items }: { items: AgentTimelineItem[] }): JSX.Element | null {
  if (items.some((i) => i.requiresApproval && i.status === "pending")) {
    return <ShieldAlert className="size-3 shrink-0 self-center text-warn animate-pulse-soft" aria-label="awaiting approval" />;
  }
  if (items.some((i) => i.status === "running")) return <Loader2 className="size-3 shrink-0 self-center animate-spin-slow text-live" aria-label="running" />;
  if (items.some((i) => i.status === "failed" || i.status === "rejected")) return <XCircle className="size-3 shrink-0 self-center text-danger" aria-label="failed" />;
  return null;
}

function activityText(row: Exclude<ConversationRow, { kind: "prompt" | "steer" | "reasoning" | "answer" | "end" | "notice" }>): {
  verb: string;
  target: React.ReactNode;
  sub: React.ReactNode;
} {
  const pending = (i: AgentTimelineItem): boolean => !!i.requiresApproval && i.status === "pending";
  switch (row.kind) {
    case "explored":
      return { verb: row.items.some((i) => i.status === "running") ? "Exploring" : "Explored", target: row.targets.join(", "), sub: null };
    case "edit": {
      const { item, change, stat } = row;
      const verb = pending(item)
        ? "Wants to edit"
        : item.status === "running"
          ? "Editing"
          : item.status === "failed" || item.status === "rejected"
            ? "Edit failed"
            : change?.title.startsWith("File created:")
              ? "Created"
              : change?.title.startsWith("File deleted:")
                ? "Deleted"
                : "Edited";
      const sub = stat ? (
        <>
          <span className="text-success">+{stat.added}</span>
          {stat.removed > 0 || stat.added === 0 ? <span className="text-danger">−{stat.removed}</span> : null}
        </>
      ) : null;
      return { verb, target: row.path, sub };
    }
    case "command": {
      const verb = pending(row.item) ? "Wants to run" : row.item.status === "running" ? "Running" : "Ran";
      return { verb, target: <code className="font-mono text-[12px]">{row.commandLine || "a command"}</code>, sub: row.result };
    }
    case "tool":
      return { verb: pending(row.item) ? "Wants to use" : "Used", target: <code className="font-mono text-[12px]">{row.item.toolName ?? "a tool"}</code>, sub: null };
    case "verification": {
      const lines = (row.item.detail ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      return { verb: row.item.title, target: null, sub: lines.length ? lines[lines.length - 1] : null };
    }
  }
}

/** A compact tool row: "Explored a, b" · "Edited path └ +14 −3" · "Ran cmd └ 3 passed · 1.82s". */
function ActivityRow({ row }: { row: Exclude<ConversationRow, { kind: "prompt" | "steer" | "reasoning" | "answer" | "end" | "notice" }> }): JSX.Element {
  const [open, setOpen] = useState(false);
  const items = rowItems(row);
  const head = items[0]!;
  const { verb, target, sub } = activityText(row);
  const errors = items.map((i) => i.error).filter((e): e is string => !!e);
  const failed = errors.length > 0 || items.some((i) => i.status === "failed" || i.status === "rejected");
  return (
    <li className="timeline-item animate-list-item" data-type={head.type} data-row={row.kind} data-failed={failed ? "true" : undefined}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="group/row flex w-full min-w-0 items-start gap-1.5 rounded-sm px-2 py-0.5 text-left outline-none hover:bg-surface-hover focus-visible:shadow-[var(--focus-ring)]"
      >
        <DisclosureChevron open={open} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className={cn("shrink-0 text-[13px] font-medium", failed ? "text-danger" : "text-fg")}>{verb}</span>
            {target ? <span className="min-w-0 truncate text-[13px] text-fg-muted">{target}</span> : null}
            <StatusGlyph items={items} />
            <span className="ml-auto pl-2">
              <Clock ts={head.timestamp} />
            </span>
          </span>
          {sub ? (
            <span className="meta-mono flex min-w-0 items-baseline gap-1.5">
              <span aria-hidden="true">└</span>
              <span className="min-w-0 truncate">{sub}</span>
            </span>
          ) : null}
        </span>
        <span className="sr-only-a11y">{open ? "Hide details" : "Show details"}</span>
      </button>
      {errors.map((error, i) => (
        <p key={i} className="whitespace-pre-wrap wrap-break-word pl-[26px] pr-2 text-[12px] text-danger">
          {error}
        </p>
      ))}
      {open ? <RowDetails items={items} /> : null}
    </li>
  );
}

/** "Details": every event behind a row, with its input and result, as the event log has them. */
function RowDetails({ items }: { items: AgentTimelineItem[] }): JSX.Element {
  return (
    <div className="mb-1 ml-[26px] mr-2 mt-0.5 flex flex-col gap-1.5 border-l border-border-subtle pl-2" data-testid="agent-row-details">
      {items.map((item) => (
        <div key={item.id} className="min-w-0">
          <div className="flex min-w-0 items-baseline gap-1.5 text-[12px] text-fg-muted">
            <span className="truncate">{item.title}</span>
            {item.toolName ? <code className="shrink-0 font-mono text-[11px]">{item.toolName}</code> : null}
            {item.status ? <span className="meta-mono shrink-0">{item.status}</span> : null}
            <span className="meta-mono ml-auto shrink-0 pl-2">{formatTime(item.timestamp)}</span>
          </div>
          {item.detail && item.type !== "thought" ? <p className="whitespace-pre-wrap wrap-break-word text-[12px] text-fg-subtle">{item.detail}</p> : null}
          <EventDetails item={item} className="mt-1" />
        </div>
      ))}
    </div>
  );
}

/**
 * The agent's answer under "agent · model · time", in Markdown through the safe preview
 * renderer: text nodes only, no raw HTML, remote images not loaded. Model output is untrusted,
 * so links to the web are not opened from here; links to files in this folder open the file.
 */
function AnswerBlock({ row, agentName }: { row: Extract<ConversationRow, { kind: "answer" }>; agentName: string }): JSX.Element {
  const blocks = useMemo(() => parseMarkdown(row.text, { idPrefix: `answer-${row.item.id}-` }), [row.text, row.item.id]);
  const onLink = useCallback((target: HrefKind) => {
    switch (target.kind) {
      case "workspace": {
        const store = useEditorStore.getState();
        const existing = store.tabs.find((t) => t.relativePath.replace(/\\/g, "/") === target.path);
        if (existing) store.setActiveTab(existing.relativePath);
        else void store.openFile(target.path);
        return;
      }
      case "external":
        toast.info("Links in agent answers are not opened", { description: target.url });
        return;
      case "blocked":
        toast.warning("This link is not opened", { description: target.reason });
        return;
      case "anchor":
        return;
    }
  }, []);
  return (
    <li className="timeline-item animate-list-item mt-1.5" data-type="answer" data-testid="agent-answer">
      <div className="flex min-w-0 items-baseline gap-1.5 px-2 text-[12px]">
        <span className="truncate font-medium text-fg-muted">{agentName}</span>
        {row.item.model ? <span className="meta-mono truncate">· {row.item.model}</span> : null}
        <Clock ts={row.item.timestamp} />
      </div>
      <div className="md-preview md-answer px-2 pt-0.5">
        <MarkdownView blocks={blocks} documentPath="" onLink={onLink} />
      </div>
    </li>
  );
}

const END_LABEL: Record<Extract<ConversationRow, { kind: "end" }>["outcome"], string> = {
  completed: "Run completed",
  failed: "Run failed",
  stopped: "Run stopped by user",
};

/** Where a run ended: a quiet rule with the outcome; a failure keeps its reason in view. */
function EndSeparator({ row }: { row: Extract<ConversationRow, { kind: "end" }> }): JSX.Element {
  return (
    <li className="timeline-item animate-list-item my-1.5" data-type="run_status" data-outcome={row.outcome}>
      <div className="flex items-center gap-2 px-2">
        <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
        <span className={cn("text-[11px]", row.outcome === "failed" ? "text-danger" : "text-fg-subtle")}>{END_LABEL[row.outcome]}</span>
        <Clock ts={row.item.timestamp} />
        <span className="h-px flex-1 bg-border-subtle" aria-hidden="true" />
      </div>
      {row.item.error ? <p className="whitespace-pre-wrap wrap-break-word px-2 pt-0.5 text-center text-[12px] text-danger">{row.item.error}</p> : null}
    </li>
  );
}

const NOTICE_ICON: Partial<Record<NonNullable<AgentTimelineItem["event"]>, React.ElementType>> = {
  "team.message": MessageSquare,
  "team.changes": GitMerge,
  "team.context": ListTree,
  "run.continued": ListTree,
  "file.shared": Radio,
  "approval.requested": ShieldAlert,
  "approval.decided": ShieldCheck,
  "model.selected": Cpu,
  "model.retrying": Cpu,
  "conflict.detected": AlertTriangle,
  "agent.waiting": Hourglass,
  "intent.created": Target,
};

/** Team context, messages, waiting, approvals, model choice…: its title and full text, quietly. */
function NoticeRow({ item }: { item: AgentTimelineItem }): JSX.Element {
  const Icon = (item.event && NOTICE_ICON[item.event]) || Info;
  const warn = item.event === "conflict.detected";
  return (
    <li className="timeline-item animate-list-item" data-type={item.type} data-event={item.event}>
      <div className="flex min-w-0 items-start gap-1.5 px-2 py-0.5">
        <Icon className={cn("mt-[3px] size-3 shrink-0", warn ? "text-warn" : "text-fg-subtle")} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-1.5">
            <span className={cn("min-w-0 wrap-break-word text-[12px]", warn ? "text-warn" : "text-fg-muted")}>{item.title}</span>
            <span className="ml-auto pl-2">
              <Clock ts={item.timestamp} />
            </span>
          </div>
          {item.detail ? <p className="whitespace-pre-wrap wrap-break-word text-[12px] text-fg-subtle">{item.detail}</p> : null}
          {item.error ? <p className="whitespace-pre-wrap wrap-break-word text-[12px] text-danger">{item.error}</p> : null}
        </div>
      </div>
    </li>
  );
}
