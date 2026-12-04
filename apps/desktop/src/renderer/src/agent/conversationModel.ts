import type { AgentTimelineItem } from "./agentStore";

/**
 * The session conversation (design plan phase C): the agent timeline read as a chat. Pure
 * functions only, so the grouping is unit tested and the view stays a thin renderer.
 *
 * Every timeline item lands in exactly one row (`rowItems`), so no event the old event log
 * showed is lost: each row keeps its source items for its "Details" disclosure.
 */

/** Tools that only look at the workspace: consecutive calls read as one "Explored …" row. */
const EXPLORE_TOOLS = new Set(["read_file", "list_files", "search", "git_status", "git_diff", "team_status"]);

export interface DiffStat {
  added: number;
  removed: number;
}

export type RunOutcome = "completed" | "failed" | "stopped";

export type ConversationRow =
  /** What the person asked; `started` is the "Run started" event that followed it. */
  | { kind: "prompt"; key: string; item: AgentTimelineItem; started: AgentTimelineItem | null }
  /** A human redirect sent to the running agent. */
  | { kind: "steer"; key: string; item: AgentTimelineItem }
  /** Text the model wrote on its way (one dim line); `live` while it is still streaming. */
  | { kind: "reasoning"; key: string; item: AgentTimelineItem; live: boolean }
  /** Consecutive read-only tool calls. */
  | { kind: "explored"; key: string; items: AgentTimelineItem[]; targets: string[] }
  /** A `write_file` call, with the `file.changed` event it caused when there is one. */
  | { kind: "edit"; key: string; item: AgentTimelineItem; change: AgentTimelineItem | null; path: string; stat: DiffStat | null }
  /** A `run_command` call and its one-line result. */
  | { kind: "command"; key: string; item: AgentTimelineItem; commandLine: string; result: string | null }
  /** Any other tool call. */
  | { kind: "tool"; key: string; item: AgentTimelineItem }
  | { kind: "verification"; key: string; item: AgentTimelineItem }
  /** The agent's answer at the end of a turn: the final text it wrote, else the run summary. */
  | { kind: "answer"; key: string; item: AgentTimelineItem; text: string; reasoning: AgentTimelineItem | null }
  /** A quiet separator where a run ended. */
  | { kind: "end"; key: string; item: AgentTimelineItem; outcome: RunOutcome }
  /** Everything else (team context, messages, waiting, approvals, model choice, …): title + detail. */
  | { kind: "notice"; key: string; item: AgentTimelineItem };

function isEvent(item: AgentTimelineItem, event: NonNullable<AgentTimelineItem["event"]>, title: string): boolean {
  return item.event === event || (item.event === undefined && item.title === title);
}

/** How a run ended, when this item is the end of a run. */
export function runOutcome(item: AgentTimelineItem): RunOutcome | null {
  if (item.type !== "run_status") return null;
  if (isEvent(item, "run.completed", "Run completed")) return "completed";
  if (isEvent(item, "run.failed", "Run failed")) return "failed";
  if (isEvent(item, "run.stopped", "Run stopped by user")) return "stopped";
  return null;
}

function stringField(input: Record<string, unknown> | undefined, key: string): string | null {
  const value = input?.[key];
  return typeof value === "string" && value.trim() ? value : null;
}

/** Number of lines in a file's text (a final newline does not start another line). */
export function lineCount(text: string): number {
  if (text === "") return 0;
  const lines = text.split(/\r\n|\r|\n/);
  return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
}

function numberField(value: unknown, key: string): number | null {
  if (!value || typeof value !== "object") return null;
  const n = (value as Record<string, unknown>)[key];
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * `+a −b` of a file write, only when the event data says it: counts in the tool output, or a
 * file the write created (every line of its content is added). A rewrite of an existing file
 * carries neither the old text nor a diff, so it has no stat rather than a guessed one.
 */
export function diffStatOf(item: AgentTimelineItem, change: AgentTimelineItem | null): DiffStat | null {
  const added = numberField(item.output, "linesAdded");
  const removed = numberField(item.output, "linesRemoved");
  if (added !== null && removed !== null) return { added, removed };
  if (item.status !== "completed" || !change || change.event !== "file.changed" || !change.title.startsWith("File created:")) return null;
  const content = item.input?.["content"];
  return typeof content === "string" ? { added: lineCount(content), removed: 0 } : null;
}

/** "npm test --watch=false": the command and its arguments as the agent asked to run them. */
export function commandLineOf(input: Record<string, unknown> | undefined): string {
  const command = stringField(input, "command") ?? "";
  const args = Array.isArray(input?.["args"]) ? (input!["args"] as unknown[]).filter((a): a is string => typeof a === "string") : [];
  return [command, ...args].join(" ").trim();
}

/** "1.82s", "340ms", "2m 05s". */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

function lastLine(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean);
  return lines.length ? lines[lines.length - 1]! : null;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** "3 passed · 1.82s" / "error: not found · exit 1 · 0.20s": the last output line, exit code and time. */
export function commandResultOf(item: AgentTimelineItem): string | null {
  const parts: string[] = [];
  const output = item.output && typeof item.output === "object" ? (item.output as Record<string, unknown>) : null;
  if (output) {
    const exitCode = typeof output["exitCode"] === "number" ? output["exitCode"] : null;
    const line = exitCode !== null && exitCode !== 0 ? (lastLine(output["stderr"]) ?? lastLine(output["stdout"])) : (lastLine(output["stdout"]) ?? lastLine(output["stderr"]));
    if (line) parts.push(clip(line, 120));
    if (exitCode !== null && exitCode !== 0) parts.push(`exit ${exitCode}`);
  }
  if (item.completedAt !== undefined) {
    const duration = formatDuration(item.completedAt - (item.startedAt ?? item.timestamp));
    if (duration) parts.push(duration);
  }
  return parts.length ? parts.join(" · ") : null;
}

/** What one read-only call looked at: a path, a folder, a search query. */
export function exploreTarget(item: AgentTimelineItem): string {
  const input = item.input;
  switch (item.toolName) {
    case "read_file":
      return stringField(input, "relativePath") ?? "a file";
    case "list_files":
      return `${stringField(input, "relativePath") ?? "."}/`.replace(/\/+$/, "/");
    case "search":
      return `“${stringField(input, "query") ?? ""}”`;
    case "git_status":
      return "git status";
    case "git_diff":
      return stringField(input, "relativePath") ? `git diff ${stringField(input, "relativePath")}` : "git diff";
    case "team_status":
      return "team status";
    default:
      return item.toolName ?? "workspace";
  }
}

/** The text a run summary was cut from: the summary without its truncation mark. */
function summaryCore(summary: string): string {
  return summary.trim().replace(/…$/, "").trim();
}

/**
 * Groups the timeline into conversation rows. `running`: a run is still going, so the last
 * thought may still be streaming.
 */
export function groupConversation(items: AgentTimelineItem[], running = false): ConversationRow[] {
  // 1. Answers: a completed run's summary is the final text the model wrote. When that text is
  //    the last thought of the turn, the thought is shown once, as the answer, at the turn's end.
  const answerFrom = new Map<number, number>(); // run.completed index → thought index
  const usedThoughts = new Set<number>();
  items.forEach((item, i) => {
    if (runOutcome(item) !== "completed") return;
    const core = summaryCore(item.detail ?? "");
    if (!core) return;
    for (let j = i - 1; j >= 0; j--) {
      const prev = items[j]!;
      if (prev.type === "user_task" || runOutcome(prev) !== null) break;
      if (prev.type === "thought") {
        if ((prev.detail ?? "").trim().startsWith(core)) {
          answerFrom.set(i, j);
          usedThoughts.add(j);
        }
        break;
      }
    }
  });

  // 2. File writes absorb the `file.changed` event they caused (same path, same turn).
  const changeOf = new Map<number, number>(); // write_file index → file.changed index
  const usedChanges = new Set<number>();
  items.forEach((item, i) => {
    if (item.type !== "tool_call" || item.toolName !== "write_file") return;
    const path = stringField(item.input, "relativePath");
    if (!path) return;
    for (let j = i + 1; j < items.length; j++) {
      const next = items[j]!;
      if (next.type === "user_task" || runOutcome(next) !== null) break;
      if (next.type === "tool_call" && next.toolName === "write_file" && stringField(next.input, "relativePath") === path) break;
      if (next.type === "file_change" && next.event === "file.changed" && next.detail === path && !usedChanges.has(j)) {
        changeOf.set(i, j);
        usedChanges.add(j);
        break;
      }
    }
  });

  const rows: ConversationRow[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    if (usedThoughts.has(i) || usedChanges.has(i)) continue;

    if (item.type === "user_task") {
      const next = items[i + 1];
      const started = next && next.type === "run_status" && isEvent(next, "run.started", "Run started") ? next : null;
      rows.push({ kind: "prompt", key: item.id, item, started });
      if (started) i++;
      continue;
    }

    if (item.type === "thought") {
      rows.push({ kind: "reasoning", key: item.id, item, live: running && i === items.length - 1 });
      continue;
    }

    if (item.type === "tool_call" && item.toolName && EXPLORE_TOOLS.has(item.toolName)) {
      const group: AgentTimelineItem[] = [item];
      while (i + 1 < items.length) {
        const next = items[i + 1]!;
        if (next.type !== "tool_call" || !next.toolName || !EXPLORE_TOOLS.has(next.toolName)) break;
        group.push(next);
        i++;
      }
      const targets = [...new Set(group.map(exploreTarget))];
      rows.push({ kind: "explored", key: item.id, items: group, targets });
      continue;
    }

    if (item.type === "tool_call" && item.toolName === "write_file") {
      const changeAt = changeOf.get(i);
      const change = changeAt !== undefined ? items[changeAt]! : null;
      rows.push({ kind: "edit", key: item.id, item, change, path: stringField(item.input, "relativePath") ?? "a file", stat: diffStatOf(item, change) });
      continue;
    }

    if (item.type === "tool_call" && item.toolName === "run_command") {
      rows.push({ kind: "command", key: item.id, item, commandLine: commandLineOf(item.input), result: commandResultOf(item) });
      continue;
    }

    if (item.type === "tool_call") {
      rows.push({ kind: "tool", key: item.id, item });
      continue;
    }

    if (item.type === "verification") {
      rows.push({ kind: "verification", key: item.id, item });
      continue;
    }

    const outcome = runOutcome(item);
    if (outcome) {
      if (outcome === "completed") {
        const thoughtAt = answerFrom.get(i);
        const reasoning = thoughtAt !== undefined ? items[thoughtAt]! : null;
        const text = (reasoning?.detail ?? item.detail ?? "").trim();
        if (text) rows.push({ kind: "answer", key: `${item.id}:answer`, item, text, reasoning });
      }
      rows.push({ kind: "end", key: item.id, item, outcome });
      continue;
    }

    if (item.type === "run_status" && item.event === "run.redirected" && item.title === "Human redirect sent") {
      rows.push({ kind: "steer", key: item.id, item });
      continue;
    }

    rows.push({ kind: "notice", key: item.id, item });
  }
  return rows;
}

/** Every timeline item a row stands for (its "Details" disclosure shows each of them). */
export function rowItems(row: ConversationRow): AgentTimelineItem[] {
  switch (row.kind) {
    case "prompt":
      return row.started ? [row.item, row.started] : [row.item];
    case "explored":
      return row.items;
    case "edit":
      return row.change ? [row.item, row.change] : [row.item];
    case "answer":
      return row.reasoning ? [row.reasoning] : [];
    default:
      return [row.item];
  }
}

// ---------------------------------------------------------------------------------------------
// Following the conversation
// ---------------------------------------------------------------------------------------------

/** Distance from the bottom (px) still counted as "at the bottom". */
export const FOLLOW_THRESHOLD = 24;

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface FollowState {
  /** Keep the newest row in view as rows arrive. */
  following: boolean;
  /** Rows arrived while the person was reading further up: show "Jump to latest". */
  unseen: boolean;
}

export const FOLLOW_START: FollowState = { following: true, unseen: false };

export function isAtBottom(m: ScrollMetrics, threshold = FOLLOW_THRESHOLD): boolean {
  return m.scrollHeight - m.scrollTop - m.clientHeight <= threshold;
}

/** The person scrolled: following resumes at the bottom and stops anywhere above it. */
export function followOnScroll(state: FollowState, m: ScrollMetrics): FollowState {
  const following = isAtBottom(m);
  const unseen = following ? false : state.unseen;
  return following === state.following && unseen === state.unseen ? state : { following, unseen };
}

/** The conversation grew: scroll along while following, otherwise leave the view and flag it. */
export function followOnGrowth(state: FollowState): { state: FollowState; scroll: boolean } {
  if (state.following) return { state, scroll: true };
  return { state: state.unseen ? state : { ...state, unseen: true }, scroll: false };
}
