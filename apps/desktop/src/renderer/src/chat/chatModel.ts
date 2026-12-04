import type { TeamChatMessage } from "@conflux/ipc";

/**
 * Team chat model (pure): merging pages, grouping for display, unread counts.
 * Message ids are ULIDs, so ordering by id is ordering by time.
 */

export const MAX_CHAT_MESSAGE = 4000;
/** Consecutive messages of one person within this window share one header. */
export const GROUP_WINDOW_MS = 5 * 60 * 1000;
/** Messages kept in memory per project (older ones are fetched again when scrolling back). */
export const MAX_KEPT = 1000;

/** Merges `incoming` into `current` by id (server copies win), oldest first, capped to the newest {@link MAX_KEPT}. */
export function mergeMessages(current: readonly TeamChatMessage[], incoming: readonly TeamChatMessage[]): TeamChatMessage[] {
  const byId = new Map<string, TeamChatMessage>();
  for (const m of current) byId.set(m.messageId, m);
  for (const m of incoming) byId.set(m.messageId, m);
  const all = [...byId.values()].sort((a, b) => (a.messageId < b.messageId ? -1 : a.messageId > b.messageId ? 1 : 0));
  return all.length > MAX_KEPT ? all.slice(all.length - MAX_KEPT) : all;
}

/** Teammates' messages newer than `lastReadId` (your own never count). */
export function unreadCount(messages: readonly TeamChatMessage[], lastReadId: string | null, myUserId: string | null): number {
  let n = 0;
  for (const m of messages) {
    if (m.author.userId === myUserId) continue;
    if (lastReadId === null || m.messageId > lastReadId) n += 1;
  }
  return n;
}

/** The newest message id, or null. */
export function newestId(messages: readonly TeamChatMessage[]): string | null {
  return messages.length ? messages[messages.length - 1]!.messageId : null;
}

export interface ChatGroup {
  key: string;
  authorId: string;
  authorName: string;
  mine: boolean;
  /** Local calendar day (`YYYY-MM-DD`) of the first message: a day separator goes before a new day. */
  day: string;
  startsDay: boolean;
  messages: TeamChatMessage[];
}

const time = (m: TeamChatMessage): number => {
  const t = Date.parse(m.createdAt);
  return Number.isFinite(t) ? t : 0;
};

export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Groups consecutive messages of one person (within {@link GROUP_WINDOW_MS}, same day). */
export function groupMessages(messages: readonly TeamChatMessage[], myUserId: string | null): ChatGroup[] {
  const groups: ChatGroup[] = [];
  let lastDay: string | null = null;
  for (const m of messages) {
    const at = time(m);
    const day = localDay(at);
    const prev = groups[groups.length - 1];
    const prevLast = prev?.messages[prev.messages.length - 1];
    if (prev && prevLast && prev.authorId === m.author.userId && prev.day === day && at - time(prevLast) <= GROUP_WINDOW_MS) {
      prev.messages.push(m);
      continue;
    }
    groups.push({
      key: m.messageId,
      authorId: m.author.userId,
      authorName: m.author.name ?? "A teammate",
      mine: m.author.userId === myUserId,
      day,
      startsDay: day !== lastDay,
      messages: [m],
    });
    lastDay = day;
  }
  return groups;
}

/** "Today", "Yesterday", or a date. */
export function dayLabel(day: string, now = Date.now()): string {
  if (day === localDay(now)) return "Today";
  if (day === localDay(now - 24 * 60 * 60 * 1000)) return "Yesterday";
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y!, (m ?? 1) - 1, d ?? 1).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

export function timeLabel(createdAt: string): string {
  const t = Date.parse(createdAt);
  return Number.isFinite(t) ? new Date(t).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }) : "";
}

/** A one-line preview for a notification. */
export function preview(body: string, max = 120): string {
  const line = body.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
